import type { Node, Query } from 'web-tree-sitter';

/**
 * COD-59: what can shadow a TS/JS call, read from the parse's tree: one query per grammar captures every scope
 * (`@container`), value binding (`@binding`) and declaration name (a named expression's as `@selfName`), and one sweep
 * files each under its innermost scope before checking calls, so nothing walks up to the root.
 */
/** Function-like nodes that open a scope: parameters, locals and declarations inside them shadow the names they bind. */
const SCOPES = `
[(function_declaration) (generator_function_declaration) (function_expression) (generator_function) (arrow_function) (method_definition) (class_static_block) (class)] @container
`;

/** Names a value binding introduces, wherever the grammar spells the pattern. */
const BINDINGS = `
(arrow_function parameter: (identifier) @binding) (variable_declarator name: (identifier) @binding) (assignment_expression left: (identifier) @binding)
(catch_clause parameter: (identifier) @binding) (for_in_statement left: (identifier) @binding) (shorthand_property_identifier_pattern) @binding
(pair_pattern value: (identifier) @binding) (array_pattern (identifier) @binding) (rest_pattern (identifier) @binding) (assignment_pattern left: (identifier) @binding)
`;

/** A declaration's own name binds around the declaration; a named expression's name inside the expression. */
const DECLARATIONS = `
(_ (function_declaration name: (identifier) @declName) @declaration) @declParent (_ (generator_function_declaration name: (identifier) @declName) @declaration) @declParent
(_ (lexical_declaration (variable_declarator name: (identifier) @declName value: [(arrow_function) (function_expression) (generator_function)])) @declaration) @declParent
(_ (variable_declaration (variable_declarator name: (identifier) @declName value: [(arrow_function) (function_expression) (generator_function)])) @declaration) @declParent
(function_expression name: (identifier) @selfName) @selfContainer (generator_function name: (identifier) @selfName) @selfContainer
`;
/** TS/TSX: typed parameters, classes, enums, namespaces and import aliases; TS parses `using f = x` as an assignment. */
export const TS_LOCALS = `${SCOPES}${BINDINGS}${DECLARATIONS}
(internal_module) @container
(required_parameter pattern: (identifier) @binding)
(optional_parameter pattern: (identifier) @binding)
(class_declaration name: (type_identifier) @declName) @declaration
(abstract_class_declaration name: (type_identifier) @declName) @declaration
(enum_declaration name: (identifier) @declName) @declaration
(import_alias (identifier) @declName) @declaration
(class name: (type_identifier) @selfName) @selfContainer
`;

/** JavaScript: plain parameters, `using` declarations, and classes and function expressions named with an identifier. */
export const JS_LOCALS = `${SCOPES}${BINDINGS}${DECLARATIONS}
(formal_parameters (identifier) @binding)
(using_declaration (variable_declarator name: (identifier) @binding))
(class_declaration name: (identifier) @declName) @declaration
(class name: (identifier) @selfName) @selfContainer
`;

/** A call the rule checks: its node, and the bound name that can shadow it (`undefined` for `this.f()`). */
export interface ShadowableCall {
  node: Node;
  name: string | undefined;
}

interface Scope {
  start: number;
  end: number;
  names: Set<string>;
}

type Item =
  | { start: number; kind: 'scope'; scope: Scope }
  | { start: number; kind: 'value' | 'declaration'; name: string; parentEnd?: number }
  | { start: number; kind: 'call'; node: Node; name: string; scopes: Scope[] };

/** Ties at one start index: a scope first (an arrow's own parameter starts with it), then a call, then a name. */
const rank = (item: Item): number => (item.kind === 'scope' ? 0 : item.kind === 'call' ? 2 : 1);

/** Every scope, binding and call the query found, as items a single start-index sweep can file. */
function scopeItems(root: Node, locals: Query, calls: readonly ShadowableCall[]): Item[] {
  const items: Item[] = [];
  const scopes = new Map<number, Scope>();
  const scopeOf = (node: Node): Scope => {
    const known = scopes.get(node.id);
    if (known) return known;
    const scope: Scope = { start: node.startIndex, end: node.endIndex, names: new Set() };
    scopes.set(node.id, scope);
    items.push({ start: scope.start, kind: 'scope', scope });
    return scope;
  };
  const matches = locals.matches(root);
  const declared = new Set(matches.flatMap((match) => match.captures.filter((capture) => capture.name === 'declName').map((capture) => capture.node.id)));
  const seen = new Set<number>();
  for (const match of matches) {
    let declaration: Node | undefined;
    let declName: Node | undefined;
    let declParent: Node | undefined;
    let selfScope: Scope | undefined;
    let selfName: Node | undefined;
    for (const capture of match.captures) {
      if (capture.name === 'container') scopeOf(capture.node);
      else if (capture.name === 'binding') {
        // `using f = x` matches twice; a function-valued declarator is a declaration, not a shadowing binding.
        if (seen.has(capture.node.id) || declared.has(capture.node.id)) continue;
        seen.add(capture.node.id);
        items.push({ start: capture.node.startIndex, kind: 'value', name: capture.node.text });
      } else if (capture.name === 'declaration') declaration = capture.node;
      else if (capture.name === 'declName') declName = capture.node;
      else if (capture.name === 'declParent') declParent = capture.node;
      else if (capture.name === 'selfContainer') selfScope = scopeOf(capture.node);
      else if (capture.name === 'selfName') selfName = capture.node;
    }
    if (declaration && declName) items.push({ start: declaration.startIndex, kind: 'declaration', name: declName.text, parentEnd: declParent?.endIndex });
    if (selfScope && selfName) selfScope.names.add(selfName.text);
  }
  for (const call of calls) items.push({ start: call.node.startIndex, kind: 'call', node: call.node, name: call.name ?? '', scopes: [] });
  return items;
}

/** The scope a name belongs to: the innermost open one, or for a declaration's name the one strictly around it. */
function owner(stack: readonly Scope[], item: Item): Scope | undefined {
  if (item.kind !== 'declaration') return stack.at(-1);
  const scope = stack.filter((entry) => entry.start < item.start).at(-1);
  // A declaration ending with its scope's body (`f` right in `run`) is no shadow: tsc and the same-file lookup agree.
  return scope?.end === item.parentEnd ? undefined : scope;
}

/**
 * The calls whose name (or `ns.f()` receiver) a function around them also binds, so linking must draw no arrow. The rule
 * is conservative: a block-scoped binding or a write after the call still counts, and a declaration's name belongs to
 * the scope around the declaration, not to the scope it opens.
 */
export function shadowedCalls(root: Node, locals: Query, calls: readonly ShadowableCall[]): ReadonlySet<number> {
  const items = scopeItems(root, locals, calls);
  items.sort((a, b) => a.start - b.start || rank(a) - rank(b) || (a.kind === 'scope' && b.kind === 'scope' ? b.scope.end - a.scope.end : 0));
  const stack: Scope[] = [];
  for (const item of items) {
    if (item.kind === 'scope') {
      while (stack.length && stack[stack.length - 1]!.end <= item.start) stack.pop();
      stack.push(item.scope);
      continue;
    }
    while (stack.length && stack[stack.length - 1]!.end <= item.start) stack.pop();
    if (item.kind === 'call') item.scopes = [...stack];
    else owner(stack, item)?.names.add(item.name);
  }
  const shadowed = new Set<number>();
  for (const item of items) {
    if (item.kind === 'call' && item.name && item.scopes.some((scope) => scope.names.has(item.name))) shadowed.add(item.node.id);
  }
  return shadowed;
}

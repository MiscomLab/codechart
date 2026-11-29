import type { Node, QueryMatch } from 'web-tree-sitter';
/** COD-59: the scopes and bindings a TS/JS call can be shadowed by, read from the shared tags matches. */
/** Function-like nodes that open a scope: parameters, locals and declarations inside them shadow the names they bind. */
const SCOPES = `
[(function_declaration) (generator_function_declaration) (function_expression) (generator_function) (arrow_function) (method_definition) (class_static_block) (class)] @container
`;
/** Names a value binding introduces, wherever the grammar spells the pattern. */
const BINDINGS = `
(arrow_function parameter: (identifier) @binding) (variable_declarator name: (identifier) @binding) (assignment_expression left: (identifier) @binding)
(catch_clause parameter: (identifier) @binding) (for_in_statement left: (identifier) @binding) (shorthand_property_identifier_pattern) @binding
(pair_pattern value: (identifier) @binding) (array_pattern (identifier) @binding) (rest_pattern (identifier) @binding) (assignment_pattern left: (identifier) @binding)
(augmented_assignment_expression left: (identifier) @binding) (update_expression argument: (identifier) @binding)
`;
/** A declaration's own name binds around the declaration; a named expression's name inside the expression. */
const DECLARATIONS = `
(_ (function_declaration name: (identifier) @declName) @declaration) @declParent (_ (generator_function_declaration name: (identifier) @declName) @declaration) @declParent
(_ (lexical_declaration (variable_declarator name: (identifier) @declName value: [(arrow_function) (function_expression)])) @declaration) @declParent
(_ (variable_declaration (variable_declarator name: (identifier) @declName value: [(arrow_function) (function_expression)])) @declaration) @declParent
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
/** A call the rule checks: its node, the bound name that can shadow it (`undefined` for `this.f()`), and the position an exempt declaration must precede (always, for a receiver). */
export interface ShadowableCall { node: Node; name: string | undefined; check?: number }
interface Scope { start: number; end: number; names: Set<string>; exempt: Map<string, number> }
type Item = { start: number; kind: 'scope'; scope: Scope } | { start: number; kind: 'value' | 'declaration'; name: string; parentStart?: number; parentEnd?: number } | { start: number; kind: 'call'; node: Node; name: string; check?: number; scopes: Scope[] };
/** Ties at one start index: a scope first (an arrow's own parameter starts with it), then a call, then a name. */
const rank = (item: Item): number => (item.kind === 'scope' ? 0 : item.kind === 'call' ? 2 : 1);
/** Every scope, binding and call the query found, as items a single start-index sweep can file. */
function scopeItems(matches: readonly QueryMatch[], calls: readonly ShadowableCall[]): Item[] {
  const items: Item[] = [];
  const scopes = new Map<number, Scope>();
  const scopeOf = (node: Node): Scope => {
    const known = scopes.get(node.id);
    if (known) return known;
    const scope: Scope = { start: node.startIndex, end: node.endIndex, names: new Set(), exempt: new Map() };
    scopes.set(node.id, scope);
    items.push({ start: scope.start, kind: 'scope', scope });
    return scope;
  };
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
    if (declaration && declName) items.push({ start: declaration.startIndex, kind: 'declaration', name: declName.text, parentStart: declParent?.startIndex, parentEnd: declParent?.endIndex });
    if (selfScope && selfName) selfScope.names.add(selfName.text);
  }
  for (const call of calls) items.push({ start: call.node.startIndex, kind: 'call', node: call.node, name: call.name ?? '', check: call.check, scopes: [] });
  return items;
}

/** The calls a function around them also binds by name or receiver: linking must draw no arrow (a conservative rule). */
export function shadowedCalls(matches: readonly QueryMatch[], calls: readonly ShadowableCall[]): ReadonlySet<number> {
  const items = scopeItems(matches, calls);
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
    else {
      // A declaration's name belongs to the scope strictly around it; the innermost open one takes a value binding.
      const scope = item.kind === 'declaration' ? stack.filter((entry) => entry.start < item.start).at(-1) : stack.at(-1);
      if (!scope) continue;
      // A declaration ending with its scope's body (`f` right in `run`) is exempt for bare calls in that body, where tsc
      // and the same-file lookup agree; receivers still see it, and calls before the body (parameter defaults) too.
      if (item.kind === 'declaration' && scope.end === item.parentEnd) scope.exempt.set(item.name, item.parentStart ?? item.start);
      else scope.names.add(item.name);
    }
  }
  const shadowed = new Set<number>();
  for (const item of items) {
    if (item.kind !== 'call' || !item.name) continue;
    const scope = [...item.scopes].reverse().find((s) => s.names.has(item.name!) || s.exempt.has(item.name!));
    if (scope && (scope.names.has(item.name!) || (scope.exempt.get(item.name!) ?? -1) > item.check!)) shadowed.add(item.node.id);
  }
  return shadowed;
}

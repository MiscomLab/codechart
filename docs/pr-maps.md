# Maps in pull requests and merge requests

Reviewers get the map too. With one CI file in the repo, the agent puts a collapsed **Map** section at the end of the PR or MR description, and CI redraws it on every push.

![PR description with the Map section open: check line, the map image, what was left out or not read, collapsed node details and the key](images/pr-map.png)

- **The image is the map from the HTML page** (same layout, kind tags, status colours and ✗ flags), following the reader's light or dark mode. Click it for full size.
- **Below it, the check in words:** ✗ claims grouped by reason with what each means, changed files not on the map, what the agent left out or didn't read, and the details of every node, collapsed.
- **Kept current:** on each push CI re-checks the map against the PR's diff and latest commit, so a file added later shows up as `✗ changed, not on map` until the agent updates the map.
- **No AI in CI, no tokens:** the map spec is stored hidden in the description; CI only re-checks and redraws it.

## Turn it on

Once per repo. It's off until you do, and nothing touches your repo without you saying yes. In the repo, ask your agent to *set up codechart PR maps*, or run:

```bash
codechart setup-pr-maps          # shows the file it would add and what runs, then asks
codechart setup-pr-maps --pr     # same, but opens a pull/merge request you merge to turn it on
```

It reads `origin` to tell GitHub from GitLab (`--host github|gitlab` when the URL says neither), shows the whole file and the token it uses, and writes only after you answer yes (`--yes` skips the question; agents use it after showing you the plan).

- **Without `--pr`** the file lands in your work tree, uncommitted, for you to review and commit.
- **With `--pr`** it opens a pull or merge request through `gh` or `glab` and leaves your work tree and branch alone: merge it to turn PR maps on, close it to say no. It's built on top of the remote's default branch and pushed as `codechart/pr-maps`. Nothing goes online before your yes: the file shown first is the template for your host, and only then does codechart fetch the default branch, check whether PR maps are already set up or a setup request exists, push and open the request, using your own git transport config (ssh command, URL rewrites, credential helper), so don't run it in a checkout you didn't clone yourself.
- **Pinned:** the CI job runs the codechart version you have installed, so an upgrade is a change you review.
- It never overwrites a file that isn't codechart's, and a second run says it's already set up. A second `--pr` run before that request is merged pushes nothing: it links the request already open (or closed) on `codechart/pr-maps`; delete that branch to open a new one.

### GitHub

Adds `.github/workflows/codechart.yml`. It uses the built-in token, no secret to add: `contents: write` to push the map image as a commit on `refs/codechart/pr-<number>` (not a branch), `pull-requests: write` to update the description. The image loads only for people who can see the repo. PRs from forks are skipped: their token can't edit the PR. A newer push cancels the run still drawing the older one.

### GitLab

Appends a `codechart-map` job to `.gitlab-ci.yml` (or creates it). The job runs in the `test` stage; if your file lists `stages:` without `test`, it gets the first stage listed (not `.pre` or `.post`), and a file listing only those two needs the setup by hand. Then add a masked CI/CD variable `CODECHART_GITLAB_TOKEN`: an access token with `api` scope from a user with at least the Developer role (GitLab's job token can't edit an MR or upload files). The command prints the link to create the token and the one to add the variable. Until the variable exists the job is skipped. The job has no fork check: it runs wherever the variable is set, so don't make the variable available to pipelines that run a fork's code. The image is a project upload, visible to project members. Merged-results pipelines and merge trains work.

Setup uses `.gitlab-ci.yaml` when it is the repo's only CI file. That works only because the project's **CI/CD configuration file** setting points at it; GitLab reads `.gitlab-ci.yml` otherwise. If both files exist, codechart can't tell which one GitLab reads, so it stops and says to set PR maps up by hand.

The job carries two rules: merge request pipelines, and branch pipelines of branches with an open merge request. In a branch pipeline it checks each open MR's pipelines and leaves an MR that gets a merge request pipeline for this push to that pipeline, which draws its map; it updates the rest. Each MR is drawn by one job per push — rarely two, when GitLab creates the merge request pipeline after the branch job has checked. A workflow that runs neither kind of pipeline for an MR (for example drafts excluded from merge request pipelines while branch pipelines with open MRs are blocked) gets no map until one runs. In a repo whose jobs all run only in merge request pipelines, each push to a branch with an open MR now also starts a branch pipeline holding only `codechart-map`, which exits at once. GitLab's `CI_OPEN_MERGE_REQUESTS` lists at most four open MRs. With merge request pipelines off, opening a merge request starts no pipeline: the map is drawn on the branch's next push. An existing `codechart-map` job is never changed, so a repo set up before this keeps its old rule until you edit it.

### Self-managed GitLab

Works on your own GitLab server: the job takes the server's address from GitLab's CI variables, so nothing names gitlab.com. What differs:

- **Setup:** when the server's name doesn't contain "gitlab", run `codechart setup-pr-maps --host gitlab`.
- **`setup-pr-maps --pr`** (and `codechart release-context`) call your `glab`. For a server other than gitlab.com they use only a login stored for it: run `glab auth login --hostname <your server>` once. Token environment variables are not passed to other servers.
- **Runners:** the job pulls the `node:22` image and downloads codechart from the npm registry. Where runners can't reach them, set `image:` to your registry's copy and the `npm_config_registry` variable to your npm mirror.
- **Certificates:** for a server certificate signed by your own authority, give the job the CA file in a `NODE_EXTRA_CA_CERTS` variable.
- **Token:** a project or group access token works as `CODECHART_GITLAB_TOKEN` (`api` scope, Developer role).

Tested on gitlab.com; the points above come from how the job works, not from a run on every GitLab version.

### By hand

Copy `templates/github-workflow.yml`, or the job (with both rules) in `templates/gitlab-ci.yml`, from the installed package (`$(npm root -g)/codechart/templates/`) and replace `codechart@latest` with a version to pin it.

## How the map gets into a PR

- **The agent adds it.** When an agent with the skill writes a PR or MR description for a change it mapped, and the repo's CI mentions `pr-sync`, it renders the map with `--pr` and pastes the section at the end. In a repo without PR maps it pastes the plain map instead, and mentions once per conversation that PR maps exist.
- **You can ask for it:** "add the codechart map to the PR".
- **By hand:** `codechart render <spec> --since main --pr` prints the section (the image link starts as a placeholder; CI publishes the image on the next push).

Trivial changes get no map, so their PRs get no section.

## The interactive page

With `pr-sync --page` the CI job also draws the full HTML page and the description links it right under the image: *Open the interactive map … with code previews*. It is the page `render` writes, with code previews of the diff behind each box, and it takes no review notes.

- **GitHub:** the page is a workflow artifact (`actions/upload-artifact`, `archive: false`). Anyone with read access to the repo can open it. Its URL exists only after the upload, so a second workflow step puts it in the description.
- **GitLab:** the page is a job artifact, so readers with access to the project's artifacts can open it. A private project needs sign-in even when its Pages are public, and the project's artifacts access setting can narrow it further. It opens as a page where GitLab Pages is on; without Pages it downloads and opens offline.
- **It expires.** GitHub keeps workflow artifacts 90 days by default; GitLab keeps job artifacts per the project's expiry setting ("Keep artifacts from most recent successful jobs" keeps the newest). Each run links its own page, so the description always points at the newest one.
- **Nothing to draw:** the job uploads nothing — GitHub logs "No files to upload", GitLab "no matching files" — and no description changes. A GitLab job cancelled after saving the page but before the upload leaves a link that 404s until the next push.

`setup-pr-maps` never edits an existing workflow or job, so a setup made before this needs `--page` and the artifact steps added by hand. GitHub: replace the existing `pr-sync` step with these three. Replace `VERSION` with the codechart version you pin (one that has `pr-sync --page`), as the setup does.

```yaml
      - run: npx --yes codechart@VERSION pr-sync --page
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
      - id: page
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          path: codechart-map/pr-${{ github.event.pull_request.number }}.html
          archive: false
          if-no-files-found: ignore
      - if: steps.page.outputs.artifact-url != ''
        run: npx --yes codechart@VERSION pr-sync --page-url "$PAGE_URL"
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          PAGE_URL: ${{ steps.page.outputs.artifact-url }}
```

GitLab:

```yaml
  script:
    - npx --yes codechart@VERSION pr-sync --page
  artifacts:
    paths:
      - codechart-map/
    when: always
```

## When CI runs and what it does

- **GitHub:** when a PR is opened, reopened, or gets new commits. Editing the description doesn't trigger it, so it never loops. **GitLab:** every merge request pipeline, and every push to a branch with an open merge request (the branch job leaves MRs that get their own merge request pipeline to it), when the token variable is set.
- **No section in the description:** it exits in a second and changes nothing. Adding the CI file doesn't put maps on every PR, only on the ones that have a section.
- **With a section:** it checks the stored map against the PR's diff at its latest commit, publishes the new image and replaces only the section; text you wrote around it stays.
- **It never rewrites the map itself.** If the code moves on, new ✗ flags appear until the agent renders the map again.
- **Skipped:** a run superseded by a newer push, a run where the spec was edited meanwhile, and repos whose config sets `defaults.output: none`.
- **Cost:** no AI and no tokens; one short CI job per push, mostly `npx` fetching codechart.

## Turn it off

- **One PR:** delete the Map section from its description.
- **The repo:** delete the CI file (or the GitLab job, or its variable). Agents go back to the plain map.

## Safety

`pr-sync` runs only in the CI job you add; it and `setup-pr-maps --pr` (after your yes) are the only commands that write outside your machine. Every network call is listed in [SECURITY.md](../SECURITY.md). Description text is escaped, the hidden spec can't break out of its comment, and only the section between its markers is replaced. Details in [SECURITY.md](../SECURITY.md).

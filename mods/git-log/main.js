import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, shared } from "herdr";

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
function category(path) {
  const p = path.toLowerCase(), name = p.split("/").pop();
  if (/(^|\/)(__generated__|generated|gen|dist|coverage|vendor)(\/|$)/.test(p) || /(?:^|\/)drizzle\/(?:meta\/|\d{4}_[^/]+\.sql$)/.test(p) || /(?:\.generated\.|\.min\.|\.gen\.ts$)/.test(name) || /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock)$/.test(name)) return "Generated";
  if (/(^|\/)(__tests__|tests?|specs?|fixtures?|__fixtures__)(\/|$)/.test(p) || /(?:^|[._-])(?:test|spec)\.[^.]+$/.test(name) || /_test\.[^.]+$/.test(name)) return "Tests";
  if (/(^|\/)(?:stories|storybook|\.storybook)(\/|$)/.test(p) || /\.(?:stories|story)\.[^.]+$/.test(name)) return "Stories";
  if (/(^|\/)(?:docs?|documentation)(\/|$)/.test(p) || /\.(?:md|mdx|rst|adoc|txt)$/.test(name)) return "Documentation";
  return "Implementation";
}

function ansiColor(n, t) {
  if (n < 16) return t[`ansi${n}`] || t.foreground;
  if (n < 232) { n -= 16; const v = x => x ? 55 + x * 40 : 0; return `#${[v(Math.floor(n / 36)), v(Math.floor(n / 6) % 6), v(n % 6)].map(x => x.toString(16).padStart(2, "0")).join("")}`; }
  const v = Math.min(255, 8 + (n - 232) * 10).toString(16).padStart(2, "0"); return `#${v}${v}${v}`;
}
function parseAnsi(text) {
  const lines = [[]]; let color = null, bold = false, dim = false, at = 0;
  const re = /\x1b\[([0-9;]*)m/g; let m;
  const append = s => { for (const [i, part] of s.split("\n").entries()) { if (i) lines.push([]); if (part) lines[lines.length - 1].push({ text: part, color, bold, dim }); } };
  while ((m = re.exec(text))) {
    append(text.slice(at, m.index)); at = re.lastIndex;
    const codes = m[1].split(";").map(x => Number(x));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) { color = null; bold = false; dim = false; }
      else if (c === 1) bold = true; else if (c === 2) dim = true; else if (c === 22) { bold = false; dim = false; }
      else if (c === 39) color = null; else if (c >= 30 && c <= 37) color = c - 30; else if (c >= 90 && c <= 97) color = c - 90 + 8;
      else if (c === 38 && codes[i + 1] === 5 && i + 2 < codes.length) { color = codes[i + 2]; i += 2; }
      else if (c === 38 && codes[i + 1] === 2 && i + 4 < codes.length) { color = `#${codes.slice(i + 2, i + 5).map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("")}`; i += 4; }
    }
  }
  append(text.slice(at)); if (!lines[lines.length - 1].length) lines.pop(); return lines;
}
// One entry per commit: its full hash between control characters (removed before
// drawing), then a line of details and a line with the subject.
const FORMAT = "%x01%H%x02%C(yellow)%h%Creset %C(cyan)%an%Creset %C(dim)%cr%Creset%C(auto)%d%Creset%n%s";
const GIT = ["--no-optional-locks", "--no-pager", "-c", "core.quotePath=false", "-c", "log.showSignature=false"];
const LIMIT = 100;

export default class GitLog extends View {
  init(_props, cx) {
    this.lines = []; this.commits = new Map(); this.repositories = []; this.context = null; this.loading = false; this.pending = false;
    this.refresh(cx); this.refreshPrs(cx);
    cx.timer.every(30000, cx => { this.refresh(cx); this.refreshPrs(cx); });
  }
  refreshPrs(cx) {
    cx.spawn(async cx => {
      try {
        const query = `{ open: search(query: "is:pr is:open author:@me", type: ISSUE, first: 100) { nodes { ... on PullRequest { number url headRefName headRefOid headRepository { nameWithOwner } state } } } merged: search(query: "is:pr is:merged author:@me sort:updated-desc", type: ISSUE, first: 100) { nodes { ... on PullRequest { number url headRefName headRefOid headRepository { nameWithOwner } state } } } }`;
        const result = await exec("gh", ["api", "graphql", "-f", `query=${query}`], { timeout: 30000 });
        if (result.code !== 0) return;
        const data = JSON.parse(result.stdout);
        if (data.errors?.length || !data.data?.open?.nodes || !data.data?.merged?.nodes) return;
        this.prs = [...data.data.open.nodes, ...data.data.merged.nodes].filter(pr => pr.headRepository?.nameWithOwner && pr.headRefName).map(pr => ({ repo: pr.headRepository.nameWithOwner.toLowerCase(), branch: pr.headRefName, commit: pr.headRefOid, state: pr.state, number: pr.number, url: pr.url }));
        cx.notify();
      } catch { /* Keep the last known PR links if GitHub is unavailable. */ }
    });
  }
  // Watches the repository's shared .git folder: commits, checkouts and fetches
  // land there, for linked worktrees too, and edits to files don't change the log.
  watch(folder, cx) {
    if (this.on || this.watched === folder) return;
    this.watched = folder;
    cx.spawn(async cx => {
      try {
        while (this.watched === folder) {
          await watchFolder(folder);
          if (this.watched === folder) this.refresh(cx);
        }
      } catch { if (this.watched === folder) this.watched = null; }
    });
  }
  refresh(cx) {
    const context = key(), { cwd, on } = location();
    if (context !== this.context) { this.context = context; this.clear(); this.error = null; this.watched = null; }
    if (!cwd) return;
    if (this.loading) { this.pending = true; return; }
    this.loading = true;
    cx.spawn(async cx => {
      try {
        const git = args => exec("git", [...GIT, ...args], { cwd, on });
        const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        if (key() !== context) return;
        if (common.code !== 0) { this.clear(); this.error = "Not a git repository"; return; }
        this.on = on; this.watch(common.stdout.trim(), cx);
        const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
        if (key() !== context) return;
        if (head.code !== 0) { this.clear(); this.error = "No commits yet"; return; }
        const [log, mine, refs, remotes, upstream] = await Promise.all([
          git(["log", "--graph", "--color=always", "-n", String(LIMIT), `--format=${FORMAT}`, "HEAD"]),
          this.mine(git),
          git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes"]),
          git(["config", "--get-regexp", "^remote\\..*\\.url$"]),
          git(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]),
        ]);
        if (key() !== context) return;
        if (log.code !== 0) { this.clear(); this.error = (log.stderr || "Cannot read git log").trim(); return; }
        const commits = new Map();
        this.lines = log.stdout.replace(/\n$/, "").split("\n").map(raw => {
          const hash = /\x01([0-9a-f]+)\x02/.exec(raw)?.[1] ?? null;
          if (hash) commits.set(hash, { hash, branches: [], mine: mine.has(hash), files: mine.get(hash) ?? [] });
          return { hash, spans: parseAnsi(raw.replace(/\x01[0-9a-f]+\x02/, ""))[0] ?? [] };
        });
        for (const line of refs.stdout.split("\n")) {
          const [, hash, ref] = /^(\S+) refs\/(?:heads|remotes\/[^/]+)\/(.+)$/.exec(line) ?? [];
          if (hash) commits.get(hash)?.branches.push(ref);
        }
        this.commits = commits; this.error = null;
        // Without an upstream git answers with an error: show no counts.
        const counts = upstream.code === 0 ? upstream.stdout.trim().split(/\s+/).map(Number) : [0, 0];
        this.ahead = counts[0]; this.behind = counts[1];
        this.repositories = (remotes.stdout ?? "").split("\n").map(line => /(?:https?:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(line)?.[1]?.toLowerCase()).filter(Boolean);
      } catch (e) { if (key() === context) this.error = String(e); }
      finally {
        this.loading = false; cx.notify();
        if (this.pending || key() !== context) { this.pending = false; this.refresh(cx); }
      }
    });
  }
  clear() { this.lines = []; this.commits = new Map(); this.repositories = []; this.ahead = 0; this.behind = 0; }

  // Your own commits among those shown: hash -> its files' line counts.
  async mine(git) {
    const [email, authors] = await Promise.all([
      git(["config", "user.email"]),
      git(["log", "-n", String(LIMIT), "--format=%H %ae", "HEAD"]),
    ]);
    const me = email.stdout.trim().toLowerCase(), mine = new Map();
    if (!me || authors.code !== 0) return mine;
    for (const line of authors.stdout.split("\n")) {
      const at = line.indexOf(" ");
      if (at > 0 && line.slice(at + 1).toLowerCase() === me) mine.set(line.slice(0, at), []);
    }
    if (!mine.size) return mine;
    const stats = await git(["log", "--no-walk=unsorted", "--numstat", "--no-renames", "--no-ext-diff", "--format=%x01%H", ...mine.keys()]);
    if (stats.code !== 0) return mine;
    let files = null;
    for (const line of stats.stdout.split("\n")) {
      if (line.startsWith("\x01")) { files = mine.get(line.slice(1)); continue; }
      const [add, del, ...path] = line.split("\t");
      if (files && path.length) files.push({ path: path.join("\t"), add: Number(add) || 0, del: Number(del) || 0 });
    }
    return mine;
  }
  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const t = theme();
    const prs = [...(this.prs ?? []), ...(shared("pr-monitor.branches") ?? [])].filter((pr, i, all) => all.findIndex(other => other.url === pr.url) === i);
    const linear = shared("pr-monitor.destination") === "linear", showTotal = shared("changes.showTotal");
    return v_flex().id("git-log").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground)
      .child(h_flex().h(38).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).text_size(13)
        .child(div().font_semibold().child("Git log")).child(div().flex_1())
        .when(this.ahead > 0, el => el.child(div().id("git-log-ahead").text_size(11).text_color(t.ansi2).tooltip("Commits to push").child(`↑${this.ahead}`)))
        .when(this.behind > 0, el => el.child(div().id("git-log-behind").text_size(11).text_color(t.ansi1).tooltip("Commits to pull").child(`↓${this.behind}`))))
      .child(div().id("git-log-scroll").flex_1().min_h(0).overflow_y_scrollbar().p(10).font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
        .children(this.error ? [div().text_color(t.dim).child(this.error)] : this.lines.map(({ hash, spans }, i) => {
          const commit = hash ? this.commits.get(hash) : null;
          const files = commit?.files ?? [];
          const filtered = files.filter(f => category(f.path) === "Implementation");
          const selected = showTotal ? files : filtered;
          const add = selected.reduce((n, f) => n + f.add, 0), del = selected.reduce((n, f) => n + f.del, 0);
          const matches = commit ? prs.filter(pr => this.repositories.includes(pr.repo) && (commit.branches.includes(pr.branch) || (pr.state === "MERGED" && commit.hash === pr.commit))) : [];
          return h_flex().id(`git-log-${i}`).whitespace_nowrap().children(spans.length ? spans.map((span, n) => {
              const isHash = commit && /^[0-9a-f]{4,}$/.test(span.text) && commit.hash.startsWith(span.text);
              return div().id(`span-${i}-${n}`).whitespace_nowrap().text_color(typeof span.color === "number" ? ansiColor(span.color, t) : span.color || (span.dim ? t.dim : t.foreground)).when(span.bold, e => e.font_bold())
                .when(Boolean(isHash), e => e.cursor_pointer().tooltip(this.copied === commit.hash ? "Copied" : "Copy commit hash").hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(commit.hash); this.copied = commit.hash; cx.notify(); }))
                .child(span.text);
            }) : [div().child(" ")])
            .when(Boolean(commit?.mine), el => el.child(div().ml(8).text_color(t.ansi2).child(`+${add}`)).child(div().ml(5).text_color(t.blocked).child(`−${del}`)).when(!showTotal && files.length !== filtered.length, el => el.child(div().ml(4).text_color(t.muted).child("*"))))
            .children(matches.map(pr => div().id(`pr-${i}-${pr.number}`).ml(8).px(5).rounded(4).border_1().border_color(t.accent).text_color(t.accent).cursor_pointer().hover(s => s.bg(t.hover)).tooltip(`Open pull request in ${linear ? "Linear" : "GitHub"}`).on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(linear ? pr.url.replace(/^https:\/\/github\.com\//, "https://linear.review/") : pr.url); }).child(`#${pr.number}${pr.state === "MERGED" ? " merged" : ""}`)));
        })));
  }
}

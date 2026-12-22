// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f5f5f2; --fg: #1c1d1f; --muted: #666a70; --line: #dfe0dc; --card: #ffffff;
  --accent: #2456a6; --accent-fg: #fff; --soft: #eceee9;
  --ok: #2b7a3d; --wait: #9a5a00; --bad: #b23a32; --off: #666a70;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141517; --fg: #e8e9ea; --muted: #a1a5ab; --line: #2c2e32; --card: #1b1c1f;
    --accent: #8db4f5; --accent-fg: #0d1626; --soft: #25272b;
    --ok: #7ccf8c; --wait: #e8b25c; --bad: #f08a80; --off: #a1a5ab;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.5; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 60rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.2rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: 1rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
main { max-width: 60rem; margin: 0 auto; padding: 1.2rem 1rem 3rem; }
footer { max-width: 60rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.4rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 1.4rem 0 .6rem; }
.card h2 { margin-top: 0; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.nowrap { white-space: nowrap; }
.break { overflow-wrap: anywhere; word-break: break-all; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 1rem; margin: 1rem 0; }
.narrow { max-width: 30rem; margin: 2rem auto; }
.stack > * + * { margin-top: .7rem; }
.grid { display: grid; gap: .7rem 1rem; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); }
.head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; }
.daynav a { margin-left: .8rem; }
.summary { color: var(--muted); }
ul.msgs { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
ul.msgs > li { padding: .8rem 1rem; border-bottom: 1px solid var(--line); }
ul.msgs > li:last-child { border-bottom: 0; }
.line1 { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .6rem; }
a.subject { color: var(--fg); font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
a.subject:hover { text-decoration: underline; }
.meta { color: var(--muted); font-size: .85rem; overflow-wrap: anywhere; }
.reason { margin: .3rem 0; overflow-wrap: anywhere; }
ul.acts { margin: .2rem 0; padding-left: 1.2rem; font-size: .9rem; }
.a-failed { color: var(--bad); }
.status { display: inline-block; border-radius: 999px; padding: 0 .55rem; font-size: .74rem; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; line-height: 1.6; }
.s-suggested, .s-partial { color: var(--wait); }
.s-applied { color: var(--ok); }
.s-failed { color: var(--bad); }
.s-skipped, .s-undone { color: var(--off); }
.buttons { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .5rem; align-items: center; }
form.inline { display: inline; margin: 0; }
form.filter { display: flex; gap: .6rem; align-items: end; flex-wrap: wrap; margin: .5rem 0; }
label { display: flex; flex-direction: column; gap: .2rem; font-size: .9rem; }
label.check { flex-direction: row; align-items: baseline; gap: .5rem; }
label.block { display: flex; }
fieldset { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .4rem; }
legend { font-weight: 600; font-size: .9rem; margin-bottom: .3rem; }
input, select, textarea { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .45rem .6rem; width: 100%; }
input[type=checkbox], input[type=radio] { width: auto; }
textarea { resize: vertical; }
button, a.button { font: inherit; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg); border-radius: 8px; padding: .4rem .9rem; cursor: pointer; text-decoration: none; display: inline-block; line-height: 1.4; }
button.quiet { background: transparent; color: var(--accent); }
button.danger { background: var(--bad); border-color: var(--bad); color: #fff; }
pre { background: var(--soft); border-radius: 8px; padding: .7rem; overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
pre.text { max-height: 30rem; overflow-y: auto; font-size: .85rem; }
code { background: var(--soft); border-radius: 4px; padding: 0 .25rem; }
.key { font-family: ui-monospace, monospace; font-size: 1.1rem; letter-spacing: .05em; }
.error { color: var(--bad); }
.warn { border-left: 3px solid var(--wait); background: var(--soft); padding: .5rem .7rem; border-radius: 0 8px 8px 0; overflow-wrap: anywhere; }
table.audit { width: 100%; border-collapse: collapse; font-size: .88rem; }
table.audit th, table.audit td { text-align: left; border-bottom: 1px solid var(--line); padding: .4rem .5rem; vertical-align: top; overflow-wrap: anywhere; }
ol.steps { padding-left: 1.2rem; }
@media (max-width: 40rem) {
  body { font-size: 16px; }
  main { padding: .8rem .7rem 2rem; }
  table.audit td:first-child { white-space: normal; }
}
`;

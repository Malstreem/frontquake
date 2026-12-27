# App files that are slow or fail

Status: **approved** and implemented. The [guide](../GUIDE.md#when-app-files-are-slow-or-fail) shows how to use it, and the [federated shop](../../examples/federated-shop/src/shell) is a complete example, with [experiments](../../tests/integration/files.spec.ts).
Read [MICROFRONTENDS.md](MICROFRONTENDS.md) and [FETCH.md](FETCH.md) first. This design joins the two.

## 1. The problem

A page made of several apps loads many script files, and each can be slow or fail on its own. Today a test decides when an app may load, and its files then arrive one after the other without a fault. So the seed cannot find these bugs:

- One file of one app fails once, and the whole page stays blank.
- An app tries again after an error, but shows itself twice.
- One app has arrived and the file it shares with another has not.

**Goal:** the seed decides when each file arrives and whether it does. The same seed gives the same run, and shrinking and replay work as they do now.

## 2. Evidence

### A real app

The app from the [trial](MICROFRONTENDS.md#tried-on-a-complete-app), in plain Playwright. One file of its login app failed on the first try and worked after that.

| File that fails once | After clicking Login | After going back or trying again | After a reload |
|---|---|---|---|
| `remoteEntry.js` | The whole page is blank, header included | Still blank | Works |
| The app's own code | The same | The same | Works |

It made no difference whether the connection was lost or the answer was 404. The second try never happens, because the page has nothing left to click.

### Browsers

From [`evidence/loading.mjs`](evidence/loading.mjs), on one Windows machine with headless Chromium 158. Each result in the table was the same in 20 of 20 runs.

| Question | Result | Consequence |
|---|---|---|
| Can an app load a file again after it failed? | Yes, with script elements, with `import()`, and if a file that a module needs had failed | An app that stays broken is a bug in the app |
| Does the app see a difference between a lost connection and a 404? | No, only an error | One kind of failure is enough |
| Does a page go on while a script is held back? | Yes. A click, a timer and a request all worked | A file can wait while other steps run |
| Do files run in the order in which they arrive? | Script elements and separate `import()` calls: yes. Files that one module imports: no, always in the order of the module | Changing the order of arrival finds real bugs, and never makes an order that browsers do not allow |
| Do we know of every file once the page says that it is quiet? | Yes, 50 of 50 files | The host can tell the engine about new files at the end of each step |

### Deploying during a run

This **already works**, without new features. In a temporary test on the [shop](../../examples/federated-shop/src), an operation called `deploy` set a variable, and a route of the test then served other files:

| What the deploy does | Cart loads before it | Cart loads after it |
|---|---|---|
| Replaces the file of the cart | Old cart | New cart next to the old shell and catalogue |
| Deletes the file of the cart | Works | The run fails with `ChunkLoadError` |

Each of the four gave one trace in 10 of 10 runs. So this design leaves deploys out, and the [guide](../GUIDE.md#deploying-during-a-run) explains the recipe.

## 3. Decision: files are like requests

| Option | Seed decides | Shrinking and replay | New concepts |
|---|---|---|---|
| **Fault rules for files (chosen)** | Which files, when, and whether | Work as they are | One option, `files` |
| Operations such as `failFile` | Only the moment. The test must know each file | Work as they are | One or more operations |
| Extend the rules for `network` | Yes | Work as they are | None, but rules that exist today would suddenly hit scripts |

```ts
const result = await frontquake.run({
  name: 'shop',
  apps: { shell: {}, cart: { code: '**/cart/*.js' }, catalogue: { code: '**/catalogue/*.js' } },
  // ...
  files: {
    faults: [
      { policy: delay({ minMs: 0, maxMs: 2000 }) },
      { policy: drop({ probability: 0.2 }), match: { node: 'cart' } },
    ],
  },
});
```

- **`match`** can name a `node`, which is the app that owns the file, and a `url`. What it leaves out applies to all.
- **`delay` and `drop`** work as for requests. A dropped file fails at the time at which it would have arrived. `duplicate` is refused.
- **Only with `files`.** Without this option everything stays as it is, so old experiments give the same traces.
- **Only for experiments with `apps`.** They already hold scripts back.

## 4. How it works

```mermaid
sequenceDiagram
  participant A as Page
  participant H as Host (Playwright)
  participant C as Coordinator (core)
  C->>H: load cart, now = 1,000 ms
  A->>H: asks for remoteEntry.js, which is held back
  H->>C: actions [file cart/f1]
  C->>C: queue cart/f1 at 1,300 ms
  Note over A,C: other steps run in the meantime
  C->>H: file cart/f1 arrives, now = 1,300 ms
  H->>A: the real file
  A->>A: the code runs, wait until quiet
  A->>H: asks for cart-app.js
  H->>C: actions [file cart/f2]
```

- **Each file is a step of its own.** `core` decides about it, in a new part `engine/files.ts`. The loader in the Playwright package only holds, releases or fails what it is told to.
- **One step for each file, not two.** A request can change the server, so it matters which way was lost. A file cannot.
- **`load` keeps its meaning:** from then on, an app may load. The rules decide what happens to its files after that.
- **An app counts as loaded** once one of its files has arrived and no file is waiting that is its own or belongs to nobody. Only then `ready` runs.
- **An app whose file failed** is not loaded: its state is `null`, and operations on it fail. The same goes if a file that belongs to nobody failed, since the app may need it. An answer such as 404 counts as a failure too. For the app that comes with the page, only the files count that the page asks for while it opens. Once an app is loaded, it stays loaded. If the page asks for the file again, that is a new file for the rules, and it can succeed.
- **Faults start with the run.** Files that the page asks for while it opens, such as the script of the shell, always arrive at once. To put an app under the rules from its first file, load it with the operation `load`.
- **Settling** lets every file arrive. A run does not end while one is on its way. An app that never tries again stays broken, and the final invariants show that.

What the report says, shortened:

```text
    #41   1000ms  cart       asks for /cart/remoteEntry.js (cart/f1)
    #47   1300ms  cart       cannot load /cart/remoteEntry.js (cart/f1): it was lost (1:drop)
    #48           shell      throws Unhandled rejection: ScriptExternalLoadError
```

### Contract changes

| Where | Change |
|---|---|
| `Experiment` | New optional `files`, with `faults` |
| `NodeAction` | New `file` (id, app, URL without query). The host reports it, not the page |
| `NodeHost` | New commands `loadFile` and `failFile`, each a complete step |
| Trace | New events `file.asked`, `file.scheduled`, `file.dropped`, `file.loaded` and `file.failed` |
| Fault ids | New group, such as `files/1:drop/cart/0` |
| In-memory nodes | A function that asks for a file, so that the engine can be tested without a browser |
| Page runtime | None, so `PROTOCOL_VERSION` stays 7 |

The public API only grows, so this can be part of any version.

## 5. Limits of this version

- **Scripts only.** Stylesheets, images and fonts load as they do today. A stylesheet that fails can keep an app from showing up, so it would come next.
- **Only what was measured in Chromium.** Other browsers may treat a failed `import()` differently.
- **Two apps that wait for the same ES module** can start in either order once it arrives, so the same seed can give two traces. The errors come in either order too if the module is lost.
  - **Cause:** Chromium up to version 161 keeps those who wait in a set ordered by memory address. In part E of [`evidence/loading.mjs`](evidence/loading.mjs), which uses Chromium alone, only the use of memory differs between runs, and either app comes first. Chromium 162 [keeps them in order](https://github.com/chromium/chromium/commit/feb57cda28). We have only read that change, not run it.
  - **Not only with `files`:** Without it, apps that load at the start come one after the other, so the module is there before the second app asks for it. If one click opens both apps, the order varies there as well. So it does if a page calls `import()` twice for one module that has not arrived.
  - **Until then:** let the page bring the module, with an `import` in its first script or a `modulepreload` link. Then 40 of 40 runs were the same. In return, the seed cannot make that file late or lose it.
- **More steps.** One start of the shop loads 5 files, so a run gets about that many steps more.
- **An app can count as loaded too early**, if its first file has arrived and the page has not asked for the next one yet. That happens if `code` includes `remoteEntry.js`.
- **Files with a hash in their name** make traces differ between builds. That is so today for errors that name a file.
- **Workers, iframes and service workers** still load files without us.

## 6. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| L1. Core | `files`, its rules, trace events, the reports, in-memory files | For many seeds: each file arrives or fails exactly once, runs repeat, failures shrink. Old experiments give the same traces |
| L2. Playwright | Real files, arriving and failing one by one | One seed gives the same trace in 20 of 20 runs, whatever the speed of the server |
| L3. Example and guide | The shop's shell in two versions: one leaves a hole when an app fails, one tries again. The recipe for deploys | The broken one fails, shrinks and replays, and the correct one passes |

## 7. Decisions

| | Question | Decision |
|---|---|---|
| 1 | A fault rule or an operation? | Fault rules. The test need not know each file, and they shrink |
| 2 | A new option, or part of `network`? | A new option, so that rules that exist today do not change |
| 3 | Always on, or only with `files`? | Only with `files`. Otherwise all old traces change, and `ready` would run later than today |
| 4 | Scripts only at first? | Yes. The bugs we saw all came from scripts |
| 5 | Leave deploys to the test? | Yes. It works today in a few lines, and only the test knows what a new version is |

## 8. What the example taught

Our first "correct" shell called `import()` in a loop. The seeds showed that this is not enough with webpack 5.114:

| What was lost | What happened on the next try | What the shop does |
|---|---|---|
| The app's own file | It loads | Nothing special |
| `remoteEntry.js` | Webpack does not ask for it again | Loads it by hand |
| A shared library | Webpack hands out a module that is only half ready, or fails for good | The shell brings the libraries |
| Any file, because of a deploy | The old `remoteEntry.js` asks for a file that is gone | A fresh `remoteEntry.js` for each attempt |

The first 20 seeds were enough to find all of this.

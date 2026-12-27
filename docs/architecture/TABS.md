# Several tabs with several apps each

Status: **approved**. The engine, in-memory nodes (P1) and real pages (P2) can do it. An example and a guide follow in P3.
Read [MICROFRONTENDS.md](MICROFRONTENDS.md) and [CRASHES.md](CRASHES.md) first. This design joins the two.

## 1. The problem

Today an experiment has either several tabs with one app each, or one tab with several apps. Real users open a shop made of several apps in two tabs. So these bugs cannot be found:

- The cart in a second tab loads late, misses a message from the first tab, and shows an old number.
- A tab is reloaded while one of its apps is still saving.
- An app of a new version talks to an app of an old version in another tab.

**Goal:** both kinds together, with every feature that exists for one of them: faults for messages, requests and files, tabs that close, crash and come back, shrinking and replay.

## 2. Evidence

We built a prototype and threw it away. It added 44 lines and removed 36, in five files, none of them in the page runtime. The test page had a shell, a list and a cart. The carts of two tabs told each other their number through a `BroadcastChannel`. All of this ran in headless Chromium on one Windows machine.

| Question | Result |
|---|---|
| Does one seed give one trace? | Yes, in 20 of 20 runs, with 6 nodes, 155 events, late files, messages and answers, and a server of random speed |
| Can a tab close, crash, reload or come back as a whole? | Yes, one trace in 8 of 8 runs for each |
| Does it find a real bug? | Yes. The second tab opened at a random moment. A cart that does not ask the others for their number was wrong for 34 of 99 seeds, and one that asks for 0 of 99 |
| Does a failure shrink? | Yes, in 17 runs, from 3 operations and 11 faults to 2 and 2 |
| How long does a short run take, with other tests next to it? | 0.5 s with one tab, 0.7 s with two, 1.1 s with four |

The shrunk failure, shortened:

```text
  Operations: 1336ms ben open, 2689ms ann/list add
  Faults:     files/0:delay/ben/shell/0, files/0:delay/ben/cart/0

    #49   2689ms  ann/cart   sends ann/cart:1 1
    #59   3116ms  ben/cart   loads /cart/app.js (ben/cart/f1), 961ms late (0:delay)
    #62           ben/cart   now has "0"
```

### What must change

The prototype and the code showed what assumes a single page today:

| Where | What goes wrong with several |
|---|---|
| Files of a reopened tab | They got the same ids again, and the run was `errored` |
| Events that nobody heard | The report named a listener in the *other* tab as the one that came too late |
| `load` for an app that is already there | Ends the run as `errored`. Once tabs reload, this can happen by chance |
| Requests that an app sends while its tab closes | The engine knows only one leaving node, but every app of the tab may send some |
| `isolate` | Knows only single nodes. If it simply took all nodes of a tab, it would also cut them off from each other |
| `converged()` | Compares the state of every node, so a cart would have to equal a shell |

## 3. Decision: a new option `tabs`

| Option | Good | Bad |
|---|---|---|
| **`tabs` next to `nodes` (chosen)** | One new word. `nodes` and `apps` stay as they are | Names of nodes are put together by the framework |
| The test writes `ann/cart` into `nodes` itself | No new option | Long lists, and a typo makes a new tab |
| `apps` for each tab | Tabs can have different apps | Repeats the same thing for almost every test |

```ts
const result = await frontquake.run({
  name: 'shop',
  seed: 1,
  url: '/',
  tabs: ['ann', 'ben'],
  nodes: ['shell', 'catalogue', 'cart'],
  apps: { shell: {}, catalogue: { code: '**/catalogue/*.js' }, cart: { code: '**/cart/*.js' } },
  operations: { add: (page) => page.getByRole('button', { name: 'Add' }).click() },
  observe: (page, app) => readState(page, app),
  workload: (rng) => [
    { atMs: rng.int(0, 1500), node: 'ben', op: 'open' },
    { atMs: 2000, node: 'ann/catalogue', op: 'add' },
  ],
  faults: [{ policy: delay({ minMs: 0, maxMs: 200 }) }],
  files: { faults: [{ policy: delay({ minMs: 0, maxMs: 1000 }), match: { node: 'cart' } }] },
  invariants: [converged({ app: 'cart' })],
});
```

- **Each tab has all the apps.** The nodes of this run are `ann/shell`, `ann/catalogue`, `ann/cart`, `ben/shell` and so on. Reports, traces and `states` use these names.
- **Operations of an app** name the app in its tab: `ann/cart`. **Operations of a tab** (`close`, `crash`, `reload`, `open`) name the tab: `ann`. Mixing them up is an error before the run starts.
- **In fault rules**, `ann/cart` is one app, `cart` is that app in every tab, and `ann` is every app of that tab. So a tab and an app may not have the same name, and neither may contain a `/`.
- **For messages, a rule that names a tab** concerns what leaves or enters the tab, not what its apps tell each other. That keeps `isolate('ann')` true to its name.
- **`observe`, `operations` and `ready`** get the name of the app, as today, so they can be reused. `url` can be a function of the tab.
- **`converged({ app })`** compares only the nodes of one app, and `select` can pick a part of their state. An app that no tab has is an error, because the check would always pass.
- **`tabs: ['ann']`** is useful too: it is one page with several apps that can close, crash and reload, which is refused today.

## 4. How it works

- **Steps still belong to a page**, and one step at a time still holds. After a step, the engine reads the state of the apps on that page only.
- **Tabs open one after the other**, in the order of `tabs`, and the apps of each in the order of `nodes`.
- **A tab goes away as a whole**, in one step. The trace has one `node.closed` for each of its apps.
- **A tab that opens for the first time**, at the start or later, holds back the apps for which the workload has a `load`. **A tab that comes back** loads its apps as the page asks for them, without waiting.
- **A tab that opens during the run** has its files under the fault rules from the very first one. If that one is lost, the tab stays blank until it is reloaded, as for a real user.
- **`load` fails** if the app is already there or its tab is closed. It no longer ends the run.
- **Ids** contain the whole name, such as `ann/cart/f1`, and after a restart `ann/cart/2.f1`.

### Contract changes

| Where | Change |
|---|---|
| `Experiment` | New optional `tabs` |
| `NodeHost` | `leave` takes away a whole page, and `sharing` answers for the page of a node |
| Trace | No new events. The configuration in the header names the tabs |
| `converged` | Also accepts `{ app }` |
| In-memory nodes | Tabs with several apps, so that the engine can be tested without a browser. A node also learns the name of its `app` |
| Page runtime | None, so `PROTOCOL_VERSION` stays 7 |

For users, the API only grows. Experiments without `tabs` keep their names, ids and traces, apart from a second `load`, which now fails instead of ending the run.

## 5. Limits of this version

- **All tabs have the same apps.** A page that never loads one of them can mark it `optional`.
- **All tabs belong to one user**, because they share cookies and storage. Two users would need two browser contexts, which cannot hear each other's channels.
- **`storage` events are not controlled.** The browser tells the other tabs itself when `localStorage` changes. In our test with two ordinary tabs, an app that sent a message in response made the run `inconclusive` in 10 of 10 runs. It is noticed, but not explored. Apps in several tabs often use these events, so this would be the most useful next feature.
- **An old and a new version side by side** should work with the [recipe for deploys](../GUIDE.md#deploying-during-a-run) and a `reload`. Untested.
- **One app must go without `code`** on real pages. Otherwise code that no app owns would have the same name in every tab.
- **Two apps in one tab that wait for the same ES module** can start in either order with Chromium up to version 161, which makes traces differ. The [limits of files](FILES.md#5-limits-of-this-version) tell why, and how to avoid it.
- **Only two tabs were tried in depth.** With four, we measured the time and nothing else.

## 6. Build order

Each step is one pull request with its own tests.

| Step | Contents | Done when |
|---|---|---|
| P1. Core. **Done** | `tabs`, names in rules and operations, whole tabs that go away, the right listener in reports, `converged({ app })`, in-memory nodes | For many seeds: runs repeat, nothing reaches an app whose tab is closed, and failures shrink. Old experiments give the same traces |
| P2. Playwright. **Done** | Several real pages with apps, ids of files after a restart, closing and reloading | One seed gives the same trace in 20 of 20 runs, for each way a tab can go away, and also if its first file is lost |
| P3. Example and guide | The shop in two tabs, in one version whose late cart shows an old number, and one that asks for it. An old and a new version side by side | The broken one fails, shrinks and replays, and the correct one passes |

## 7. Decisions made

| | Question | Decision |
|---|---|---|
| 1 | A new option `tabs`, or full names in `nodes`? | `tabs`. Shorter, and a typo is an error |
| 2 | May tabs have different apps? | Not at first. `optional` covers most cases |
| 3 | Can a rule name just an app or just a tab? | Yes. "Every cart is slow" is what tests want to say |
| 4 | Does `isolate('ann')` leave messages inside the tab alone? | Yes. A tab that is cut off from the others can still talk to itself |
| 5 | Control `storage` events now? | No, in a design of its own afterwards. They matter for ordinary tabs too |

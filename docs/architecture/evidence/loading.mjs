// Throwaway architecture probe. NOT SDK code.
// What does a page do while a script is held back, and after one has failed?
// Usage: node loading.mjs <path to a Chromium executable>   (needs playwright-core)
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const RUNS = 20;
const files = {
  '/': '<!doctype html><title>probe</title>',
  '/a.js': `(window.ran ??= []).push('a'); export {};`,
  '/b.js': `(window.ran ??= []).push('b'); export {};`,
  '/parent.js': `import '/a.js'; import '/b.js'; window.ran.push('parent');`,
  '/shared.js': '',
  '/first.js': `import '/shared.js'; (window.ran ??= []).push('first');`,
  '/second.js': `import '/shared.js'; (window.ran ??= []).push('second');`,
  '/plain-a.js': `(window.ran ??= []).push('a');`,
  '/plain-b.js': `(window.ran ??= []).push('b');`,
};
const server = createServer(({ url }, response) => {
  const body = files[url];
  response.statusCode = body === undefined ? 404 : 200;
  response.setHeader('content-type', /js$/.test(url) ? 'text/javascript' : 'text/html');
  response.end(body ?? '');
});
await new Promise((resolve) => server.listen(0, resolve));
const url = `http://localhost:${server.address().port}/`;
const browser = await chromium.launch({ executablePath: process.argv[2] });
const out = (what, value) => console.log(what.padEnd(66), JSON.stringify(value));
out('browser', browser.version());

/** Calls `test` on a new page many times, and counts the answers. */
async function count(what, test) {
  const answers = {};
  let left = RUNS;
  const worker = async () => {
    while (left-- > 0) {
      const page = await browser.newPage();
      const answer = JSON.stringify(await test(page));
      answers[answer] = (answers[answer] ?? 0) + 1;
      await page.close();
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  out(what, answers);
}

const ran = (page) => page.evaluate(() => window.ran ?? []);
/** Adds a script element, and tells how it ended. */
const addScript = (page, src) =>
  page.evaluate(
    (path) =>
      new Promise((resolve) => {
        const script = Object.assign(document.createElement('script'), { src: path });
        script.onload = () => resolve('loaded');
        script.onerror = () => resolve('error');
        document.head.append(script);
      }),
    src,
  );
const importIt = (page, path) =>
  page.evaluate(
    (p) =>
      import(p).then(
        () => 'loaded',
        (error) => error.name,
      ),
    path,
  );

// ---- A. Can an app try again after a file has failed? ----
for (const [how, fail] of [
  ['connection lost', (route) => route.abort('connectionfailed')],
  ['answer 404', (route) => route.fulfill({ status: 404 })],
]) {
  for (const [kind, load, file, broken] of [
    ['script element', addScript, '/plain-a.js', '/plain-a.js'],
    ['import()', importIt, '/a.js', '/a.js'],
    ['import(), a file it needs fails', importIt, '/parent.js', '/a.js'],
  ]) {
    await count(`A  ${how}, ${kind}: first and second try`, async (page) => {
      let failures = 1;
      await page.route(`**${broken}`, (route) => (failures-- > 0 ? fail(route) : route.continue()));
      await page.goto(url);
      return [await load(page, file), await load(page, file)];
    });
  }
}

// ---- B. Does the page go on while a script is held back? ----
await count('B  a click, a timer and a fetch while a script is held', async (page) => {
  let release;
  await page.route('**/plain-a.js', (route) => (release = () => route.continue()));
  await page.goto(url);
  await page.evaluate(() => {
    window.log = [];
    document.body.innerHTML = '<button>x</button>';
    document.querySelector('button').onclick = () => {
      window.log.push('click');
      setTimeout(() => window.log.push('timer'));
      fetch('/').then(() => window.log.push('fetch'));
    };
    document.head.append(Object.assign(document.createElement('script'), { src: '/plain-a.js' }));
  });
  while (!release) await sleep(2);
  await page.click('button');
  await page.waitForFunction(() => window.log.length === 3);
  const before = await ran(page);
  await release();
  await page.waitForFunction(() => window.ran);
  return [(await page.evaluate(() => window.log)).sort(), before, await ran(page)];
});

// ---- C. Do files run in the order in which they arrive? ----
/** Lets b arrive well before a. */
async function backwards(page, start) {
  const held = new Map();
  await page.route(/[ab]\.js$/, (route) => {
    held.set(/([ab])\.js$/.exec(route.request().url())[1], route);
  });
  await page.goto(url);
  await page.evaluate(start);
  while (held.size < 2) await sleep(2);
  await held.get('b').continue();
  await sleep(50);
  const early = await ran(page);
  await held.get('a').continue();
  await page.waitForFunction(() => window.ran?.length >= 2);
  await sleep(20);
  return { early, all: await ran(page) };
}
await count('C  two script elements, b arrives first', (page) =>
  backwards(page, () => {
    for (const src of ['/plain-a.js', '/plain-b.js'])
      document.head.append(Object.assign(document.createElement('script'), { src }));
  }),
);
await count('C  two import() calls, b arrives first', (page) =>
  backwards(page, () => {
    import('/a.js');
    import('/b.js');
  }),
);
await count('C  one module that imports both, b arrives first', (page) =>
  backwards(page, () => {
    import('/parent.js');
  }),
);

// ---- D. Do we know of all files by the time the page says that it is quiet? ----
await count('D  scripts known when a later request of the page arrives', async (page) => {
  let known = 0;
  let atMark;
  await page.route('**/some*.js', (route) => {
    known++;
    return route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  await page.route('**/mark', (route) => {
    atMark = known;
    return route.fulfill({ status: 204 });
  });
  await page.goto(url);
  await page.evaluate(async () => {
    for (let i = 0; i < 25; i++) {
      document.head.append(
        Object.assign(document.createElement('script'), { src: `/some${i}.js` }),
      );
      import(`/some-module${i}.js`);
    }
    await new Promise((resolve) => setTimeout(resolve));
    await fetch('/mark');
  });
  return atMark;
});

// ---- E. Which of two modules runs first if both wait for the same one? ----
for (const [what, usesMemory] of [
  ['the same use of memory', false],
  ['a random use of memory', true],
]) {
  await count(`E  two modules wait for a third, ${what}`, async (page) => {
    let release;
    await page.route('**/shared.js', (route) => (release = () => route.continue()));
    await page.goto(url);
    // Nothing that the page can see depends on this, only where later objects are in memory.
    await page.evaluate(
      (objects) => {
        window.kept = Array.from({ length: objects }, () => new AbortController());
      },
      usesMemory ? Math.random() * 5000 : 0,
    );
    for (const path of ['/first.js', '/second.js']) {
      const arrived = page.waitForEvent('requestfinished', (r) => r.url().endsWith(path));
      await page.evaluate((p) => void import(p), path);
      await arrived;
      await sleep(50);
    }
    await release();
    await page.waitForFunction(() => window.ran?.length === 2);
    return ran(page);
  });
}

await browser.close();
server.close();

import webpack from 'webpack';

/**
 * Used by both apps, but loaded once. The shell brings them along (`eager`), so that no app
 * depends on a file of another one. The apps keep copies for pages without this shell.
 */
const share = (options) =>
  Object.fromEntries(
    ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].map((name) => [
      name,
      { singleton: true, ...options },
    ]),
  );

/** Each app is a build of its own, as if another team deployed it. */
const app = (name, entry, federation) => ({
  name,
  mode: 'production',
  entry,
  output: {
    path: `${import.meta.dirname}/dist/${name}`,
    publicPath: `/${name}/`,
    uniqueName: name,
    clean: true,
  },
  resolve: { extensions: ['.tsx', '.ts', '.js'] },
  module: {
    rules: [
      { test: /\.tsx?$/, loader: 'esbuild-loader', options: { target: 'es2022' } },
      { test: /\.html$/, type: 'asset/resource', generator: { filename: '../index.html' } },
      { test: /\.css$/, type: 'asset/resource', generator: { filename: 'design.css' } },
    ],
  },
  plugins: [new webpack.container.ModuleFederationPlugin({ name, ...federation })],
});

const remote = (name) =>
  app(
    name,
    {},
    {
      filename: 'remoteEntry.js',
      // The name makes the file that holds only this app's code easy to find.
      exposes: { './app': { import: `./src/${name}/app.tsx`, name: `${name}-app` } },
      shared: share(),
    },
  );

export default [
  app('shell', './src/shell/main.ts', { shared: share({ eager: true }) }),
  remote('catalogue'),
  remote('cart'),
];

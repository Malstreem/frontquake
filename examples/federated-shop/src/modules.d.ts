declare module '*.html';
declare module '*.css';
declare module 'catalogue/app' {
  export const mount: import('./contract').App['mount'];
}
declare module 'cart/app' {
  export const mount: import('./contract').App['mount'];
}

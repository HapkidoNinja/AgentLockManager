// Vite's `?raw` imports: a file's text as a string. Used by tests that check scripts and docs.
declare module "*?raw" {
  const text: string;
  export default text;
}

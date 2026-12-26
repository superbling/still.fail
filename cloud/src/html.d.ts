/** A page imported whole, as its text (wrangler's default rule for .html; selfhost/rules-wasm.ts for esbuild). */
declare module "*.html" {
  const text: string;
  export default text;
}

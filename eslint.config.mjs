import js from "@eslint/js";
import hooks from "eslint-plugin-react-hooks";
import ts from "typescript-eslint";

export default ts.config(
  // The browser service in services/ has its own packages, rules and checks.
  { ignores: ["**/dist/**", "**/.next/**", "**/node_modules/**", "**/next-env.d.ts", "**/test-results/**", "supabase/**", "services/**"] },
  js.configs.recommended, ...ts.configs.recommended,
  { files: ["**/*.mjs"], languageOptions: { globals: { process: "readonly", console: "readonly", URL: "readonly", fetch: "readonly", setTimeout: "readonly" } } },
  { files: ["apps/web/**/*.{ts,tsx}"], plugins: { "react-hooks": hooks }, rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "error" } },
  { rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }], eqeqeq: ["error", "always", { null: "ignore" }] } },
  // A browser's own objects and HAR files, message templates and the stand-in for Stripe hold data of any shape.
  { files: ["apps/worker/src/notify.ts", "tests/billing/fake-stripe.ts", "packages/engine/src/visit.ts"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
);

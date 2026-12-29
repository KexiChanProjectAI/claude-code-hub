import { createCoverageConfig } from "../vitest.base.mts";

export default createCoverageConfig({
  name: "dynamic-pricing",
  environment: "happy-dom",
  testFiles: [
    "tests/unit/lib/dynamic-pricing.test.ts",
    "tests/unit/lib/dynamic-pricing-form.test.ts",
    "tests/unit/lib/cost-calculation-dynamic-pricing.test.ts",
    "tests/unit/lib/price-data-dynamic-tiers.test.ts",
    "tests/unit/lib/redis/long-context-session-tier.test.ts",
    "tests/unit/proxy/dynamic-pricing.test.ts",
    "tests/unit/settings/prices/dynamic-pricing-editor-ui.test.tsx",
    "tests/unit/lib/cost-calculation*.test.ts",
    "tests/unit/lib/price-data*.test.ts",
  ],
  sourceFiles: [
    "src/lib/utils/dynamic-pricing.ts",
    "src/lib/utils/dynamic-pricing-form.ts",
    "src/lib/redis/long-context-session-tier.ts",
    "src/lib/utils/cost-calculation.ts",
    "src/lib/utils/price-data.ts",
    "src/app/v1/_lib/proxy/dynamic-pricing.ts",
    "src/app/[locale]/settings/prices/_components/dynamic-pricing-editor.tsx",
  ],
  thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
});

/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest/presets/default-esm",
  testEnvironment: "node",
  rootDir: ".",
  roots: ["<rootDir>/src"],
  extensionsToTreatAsEsm: [".ts"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  transform: {
    "^.+\\.ts$": ["ts-jest", { useESM: true, tsconfig: "tsconfig.jest.json" }],
  },
  testMatch: ["**/*.test.ts"],
  clearMocks: true,
  collectCoverage: false,
  collectCoverageFrom: [
    "src/{commands,services,templates,utils}/**/*.ts",
    "src/internal-bot/**/*.ts",
    "src/web-api/**/*.ts",
    "!src/**/*.test.ts",
    "!src/**/*.d.ts",
    "!src/internal-bot/start.ts",
    "!src/web-api/index.ts",
  ],
  coverageDirectory: "coverage",
  coverageReporters: ["text", "text-summary", "html", "lcov"],
  coverageThreshold: {
    global: {
      branches: 80,
      functions: 80,
      lines: 80,
      statements: 80,
    },
    "./src/internal-bot/dashboard.ts": {
      branches: 80,
      functions: 80,
      lines: 80,
      statements: 80,
    },
    "./src/services/payout-dashboard.service.ts": {
      branches: 80,
      functions: 80,
      lines: 80,
      statements: 80,
    },
  },
};

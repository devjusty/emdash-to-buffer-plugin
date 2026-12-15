import { emdashPluginTest } from "@emdash-cms/plugin-test/config";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [emdashPluginTest()],
	test: {
		include: ["tests/host/**/*.test.ts"],
		testTimeout: 30000,
		fileParallelism: false,
	},
});

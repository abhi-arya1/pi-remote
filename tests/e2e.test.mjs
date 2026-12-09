import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerPiModuleResolver } from "../src/resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

registerPiModuleResolver(rootDir);

test("extensions-bridge loads clean-dark theme and compact-ui from colocated pi-extensions", async () => {
	const { findPiExtensionsDir, loadClientUiExtensions, resolveToolRenderer } = await import(
		"../src/extensions-bridge.ts"
	);
	const extDir = findPiExtensionsDir();
	assert.ok(extDir, "Expected colocated ../pi-extensions directory to be found");

	const loaded = await loadClientUiExtensions(extDir);
	assert.equal(loaded.themeName, "clean-dark");
	assert.ok(loaded.themePath?.endsWith("clean-dark.json"), `Expected clean-dark.json, got ${loaded.themePath}`);
	assert.equal(loaded.warnings.length, 0, `Unexpected warnings: ${loaded.warnings.join("; ")}`);
	assert.ok(loaded.markdownTransformers.length >= 1, "Expected compact-ui markdown transformer");
	assert.ok(loaded.toolRendererResolvers.length >= 1, "Expected compact-ui tool renderer resolver");
	assert.ok(loaded.tuiTurboTargets.includes("Container"), `Expected tui-turbo Container patch, got: ${loaded.tuiTurboTargets.join(",")}`);
	assert.ok(loaded.tuiTurboTargets.includes("ScrollView"), `Expected tui-turbo ScrollView patch, got: ${loaded.tuiTurboTargets.join(",")}`);

	const bashRenderer = resolveToolRenderer(loaded.toolRendererResolvers, "bash");
	assert.ok(bashRenderer?.renderCall, "Expected compact-ui renderCall for bash");
	assert.ok(bashRenderer?.renderResult, "Expected compact-ui renderResult for bash");
});

test("daemon + transport WebSocket lifecycle, auth, health, and Pi RPC session", async () => {
	const { startDaemon } = await import("../src/daemon.ts");
	const { DaemonConnection } = await import("../src/transport.ts");

	const daemon = await startDaemon({
		host: "127.0.0.1",
		port: 0,
		token: "test-secret",
		defaultCwd: rootDir,
		defaultPiArgs: ["--no-session", "--no-mcp"],
	});

	try {
		// Health endpoint works
		const baseUrl = `http://127.0.0.1:${daemon.port}`;
		const healthRes = await fetch(`${baseUrl}/health`);
		assert.equal(healthRes.status, 200);
		const health = await healthRes.json();
		assert.equal(health.ok, true);

		// Verify self-hosted no-git-clone installer endpoints
		const installRes = await fetch(`${baseUrl}/install.sh`);
		assert.equal(installRes.status, 200);
		const installScript = await installRes.text();
		assert.match(installScript, /bundle\.tar\.gz/);
		assert.match(installScript, /clean-dark\.json/);

		const bundleRes = await fetch(`${baseUrl}/bundle.tar.gz`);
		assert.equal(bundleRes.status, 200);
		const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer());
		assert.ok(bundleBytes.length > 500, "bundle.tar.gz should be non-empty");

		const themeRes = await fetch(`${baseUrl}/ui/clean-dark.json`);
		assert.equal(themeRes.status, 200);
		const themeJson = await themeRes.json();
		assert.equal(themeJson.name, "clean-dark");

		const compactRes = await fetch(`${baseUrl}/ui/compact-ui.ts`);
		assert.equal(compactRes.status, 200);
		const compactSrc = await compactRes.text();
		assert.match(compactSrc, /registerToolRenderer/);

		const turboRes = await fetch(`${baseUrl}/ui/tui-turbo-core.ts`);
		assert.equal(turboRes.status, 200);
		const turboSrc = await turboRes.text();
		assert.match(turboSrc, /installTuiTurbo/);

		// Unauthorized client is rejected
		const badConn = new DaemonConnection(`ws://127.0.0.1:${daemon.port}`, "wrong-token");
		await assert.rejects(() => badConn.connect());

		// Authorized client connects, creates a real Pi RPC session, attaches, queries state & commands
		const conn = new DaemonConnection(`ws://127.0.0.1:${daemon.port}`, "test-secret");
		const hello = await conn.connect();
		assert.ok(hello.host.length > 0);
		assert.equal(hello.sessions.length, 0);

		const created = await conn.createSession({ cwd: rootDir, name: "smoke-test" });
		assert.equal(created.id, "smoke-test");
		assert.equal(created.alive, true);

		const { snapshot } = await conn.attach(created.id);
		assert.equal(snapshot.session.id, "smoke-test");
		assert.ok(snapshot.state, "Expected live RpcSessionState from Pi RPC process");
		assert.ok(Array.isArray(snapshot.messages));

		const stateViaRpc = await conn.sendRpc(created.id, { type: "get_state" });
		assert.equal(stateViaRpc.sessionId, snapshot.state.sessionId);

		const list = await conn.listSessions();
		assert.equal(list.length, 1);
		assert.equal(list[0].attachedClients, 1);

		await conn.killSession(created.id);
		const afterKill = await conn.listSessions();
		assert.equal(afterKill.length, 0);

		conn.close();
	} finally {
		await daemon.close();
	}
});

import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

process.env.PI_REMOTE_ROOT = rootDir;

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
		const healthRes = await fetch(`http://127.0.0.1:${daemon.port}/health`);
		assert.equal(healthRes.status, 200);
		const health = await healthRes.json();
		assert.equal(health.ok, true);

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

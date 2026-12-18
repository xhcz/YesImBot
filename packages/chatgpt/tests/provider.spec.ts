import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { generateKeyPair, SignJWT } from "jose";
import { afterEach, it, expect, vi, onTestFinished } from "vitest";

import { ProviderConfigSchema } from "../../core/src/model/config";
import { ExternalChatRegistry } from "../../core/src/model/external";
import { ProviderFactoryRegistry } from "../../core/src/model/factories";
import { ProviderInstance } from "../../core/src/model/provider-instance";
import { loggingStub } from "../../core/tests/helpers/yesimbot";
import { Account, sessionFromToken } from "../src/account";
import { request, toResponses } from "../src/responses";
afterEach(() => vi.unstubAllGlobals());
const issued = { access_token: "a", refresh_token: "r", expires_in: 3600, scope: "openid chatgpt.tokens.use.direct" };
async function fixture() {
    const directory = await mkdtemp(path.join(tmpdir(), "yib-auth-"));
    const s = createServer();
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    const a = new Account(directory, port);
    onTestFinished(async () => {
        await a.stop();
        await rm(directory, { recursive: true, force: true });
    });
    await a.init();
    return { a, directory, file: path.join(directory, "session.json") };
}
it("accepts only the active loopback callback, never exchanges a denial", async () => {
    const { a, file } = await fixture();
    const url = new URL(await a.login(vi.fn()));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const cb = new URL(url.searchParams.get("redirect_uri")!);
    cb.searchParams.set("error", "access_denied");
    expect(await callback(cb)).toBe(403);
    expect(a.pending).toBe(true);
    cb.searchParams.set("state", url.searchParams.get("state")!);
    expect(await callback(cb)).toBe(400);
    expect(a.connected).toBe(false);
    expect(a.pending).toBe(false);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
});
it("rejects access without inference consent", () => {
    expect(() => sessionFromToken({ ...issued, scope: "openid" }, "id", "u")).toThrow("套餐");
});
it("restores the host, rotates once under concurrency and lists only visible models", async () => {
    const { a, file } = await fixture();
    const state = JSON.parse(await readFile(file, "utf8"));
    state.session = { ...sessionFromToken(issued, "client", "u"), expires: 0 };
    await writeFile(file, JSON.stringify(state));
    await a.init();
    const mock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ...issued, access_token: "b", refresh_token: "next" }))
        .mockResolvedValueOnce(
            Response.json({
                models: [
                    { visibility: "list", slug: "m" },
                    { visibility: "hide", slug: "h" },
                ],
            }),
        );
    vi.stubGlobal("fetch", mock);
    expect(await Promise.all([a.token(), a.token()])).toEqual(["b", "b"]);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ host: state.host, session: { refresh: "next" } });
    await a.sync();
    expect(a.models).toEqual([{ slug: "m", display_name: "m" }]);
    await a.logout();
    expect(a.connected).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ host: state.host });
});
const msg = { type: "message", content: [{ type: "output_text", text: "ok" }] };
const done = (output = [msg] as any[]) => ({
    type: "response.completed",
    response: { status: "completed", id: "r", output, usage: { input_tokens: 5, output_tokens: 2 } },
});
function stream(...events: unknown[]) {
    return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
}
it.each([true, false])("routes a cached core model through a replaceable extension, stream=%s", async (streaming) => {
    const registry = new ExternalChatRegistry();
    const cfg = ProviderConfigSchema({ name: "example", type: "External", models: [{ modelId: "m" }] });
    const instance = new ProviderInstance(
        { yesimbot: {} } as any,
        cfg,
        ProviderFactoryRegistry.get("External")!.createClient(cfg),
        loggingStub(),
        undefined,
        undefined,
        registry,
    );
    const model = instance.getChatModel("m")!;
    const ask = () => model.chat({ messages: [{ role: "user", content: "hello" }], singleStep: true, stream: streaming });
    const mock = vi.fn(async () => stream({ type: "response.output_text.delta", delta: "o" }, done()));
    vi.stubGlobal("fetch", mock);
    const provider = { models: () => ["m"], request: (body: any, signal: AbortSignal) => request(body, "abc", signal) };
    const off = registry.register("example", provider);
    expect(() => registry.register("example", provider)).toThrow("注册");
    const reply = await ask();
    expect(reply.text).toBe("ok");
    expect(reply.usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 2 });
    off();
    await expect(ask()).rejects.toThrow();
    expect(mock).toHaveBeenCalledTimes(1);
    registry.register("example", provider);
    off();
    expect((await ask()).text).toBe("ok");
});
it("drops unsupported sampling fields and preserves images and tool history", () => {
    const value = toResponses({
        model: "m",
        temperature: 1,
        messages: [
            { role: "system", content: "hello" },
            { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
            { role: "assistant", tool_calls: [{ id: "a", function: { name: "f", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "a", content: "answer" },
        ],
    });
    expect(value).not.toHaveProperty("temperature");
    expect(value).toMatchObject({
        store: false,
        stream: true,
        input: [
            { role: "developer" },
            { content: [{ type: "input_image" }] },
            { type: "function_call", call_id: "a" },
            { type: "function_call_output", call_id: "a" },
        ],
    });
});
it("does not accept broken streams or unregistered calls", async () => {
    const mock = vi
        .fn()
        .mockResolvedValueOnce(stream({ type: "response.output_text.delta", delta: "partial" }))
        .mockResolvedValueOnce(stream(done([{ type: "function_call", namespace: "yesimbot", name: "unknown", call_id: "c", arguments: "{}" }])));
    vi.stubGlobal("fetch", mock);
    const signal = new AbortController().signal;
    const ask = () => request({ model: "m", messages: [] }, "abc", signal);
    await expect(ask()).rejects.toThrow("提前结束");
    await expect(ask()).rejects.toThrow("未授权");
});

function callback(url: URL) {
    if (url.hostname !== "127.0.0.1") throw new Error("loopback only");
    return new Promise<number | undefined>((resolve, reject) =>
        get(url, (r) => {
            r.resume();
            resolve(r.statusCode);
        }).on("error", reject),
    );
}
const jwks = vi.hoisted(() => ({ key: undefined as CryptoKey | undefined }));
vi.mock("jose", async (importOriginal) => ({ ...(await importOriginal<typeof import("jose")>()), createRemoteJWKSet: () => async () => jwks.key }));
it.each([true, false])("checks signed identity and nonce before saving credentials, valid=%s", async (valid) => {
    const { a, file } = await fixture();
    const kp = await generateKeyPair("RS256");
    jwks.key = kp.publicKey;
    const ready = vi.fn();
    const url = new URL(await a.login(ready));
    const cb = new URL(url.searchParams.get("redirect_uri")!);
    cb.search = new URLSearchParams({ client_id: "demo", state: url.searchParams.get("state")!, code: "one-time" }).toString();
    const id = await new SignJWT({ nonce: valid ? url.searchParams.get("nonce") : "bad" })
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer("https://auth.openai.com")
        .setSubject("subject")
        .setAudience("demo")
        .setExpirationTime("1h")
        .sign(kp.privateKey);
    const exchange = vi.fn().mockResolvedValueOnce(Response.json({ ...issued, id_token: id }));
    vi.stubGlobal("fetch", exchange);
    expect(await callback(cb)).toBe(200);
    await vi.waitFor(() => expect(a.status).toMatch(/已验证|验证失败/));
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(a.connected).toBe(valid);
    expect(ready).toHaveBeenCalledTimes(Number(valid));
    expect(Boolean(JSON.parse(await readFile(file, "utf8")).session)).toBe(valid);
});

it.each([true, false])("accepts a complete namespaced native tool call through the core, stream=%s", async (streaming) => {
    const registry = new ExternalChatRegistry();
    const cfg = ProviderConfigSchema({
        name: "bot",
        type: "External",
        models: [{ modelId: "m", abilities: ["对话", "函数调用"], disableNativeToolCalling: false }],
    });
    const model = new ProviderInstance(
        { yesimbot: {} } as any,
        cfg,
        ProviderFactoryRegistry.get("External")!.createClient(cfg),
        loggingStub(),
        undefined,
        undefined,
        registry,
    ).getChatModel("m")!;
    const mock = vi.fn(async () => stream(done([{ type: "function_call", namespace: "yesimbot", name: "lookup", call_id: "c1", arguments: "{}" }])));
    vi.stubGlobal("fetch", mock);
    registry.register("bot", { models: () => ["m"], request: (body, signal) => request(body, "abc", signal) });
    const result = await model.chat({
        messages: [{ role: "user", content: "hello" }],
        singleStep: true,
        stream: streaming,
        toolChoice: "required",
        tools: [{ type: "function", function: { name: "lookup", description: "lookup", parameters: { type: "object", properties: {} } } }],
    });
    expect(result.toolCalls?.[0]).toMatchObject({ toolName: "lookup", toolCallId: "c1" });
});
it("aborts in-flight calls when the provider unloads and rejects stale catalog entries", async () => {
    const registry = new ExternalChatRegistry();
    const models = ["m"];
    let signal: AbortSignal | undefined;
    const remove = registry.register("test", {
        models: () => models,
        request: async (_, s) => {
            signal = s;
            return Response.json({});
        },
    });
    const ask = () => registry.transport("test")("https://external.invalid", { body: '{"model":"m"}' });
    await ask();
    models.pop();
    await expect(ask()).rejects.toThrow("下线");
    remove();
    expect(signal?.aborted).toBe(true);
});

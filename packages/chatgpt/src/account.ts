import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile, chmod } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { createRemoteJWKSet, jwtVerify } from "jose";

const issuer = "https://auth.openai.com";
export const resource = "https://api.openai.com/v1";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const random = () => randomBytes(32).toString("base64url");
const scopes = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
interface Session {
    client: string;
    subject: string;
    label?: string;
    access: string;
    refresh: string;
    expires: number;
    scope: string;
}
type State = { host: string; session?: Session };
export type Model = { slug: string; display_name: string };

async function readJson(url: string, init: RequestInit = {}) {
    const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error("OpenAI HTTP " + res.status);
    return res.json() as Promise<Record<string, unknown>>;
}
async function tokens(params: Record<string, string>) {
    return readJson(issuer + "/api/accounts/oauth/token", { method: "POST", body: new URLSearchParams({ ...params, resource }) });
}

export function sessionFromToken(data: Record<string, unknown>, client: string, subject: string, previousScope?: string): Session {
    const scope = data.scope ?? previousScope;
    if (typeof scope !== "string" || !scope.split(" ").includes("chatgpt.tokens.use.direct")) throw new Error("未授权套餐推理");
    if (
        typeof data.access_token !== "string" ||
        !data.access_token ||
        typeof data.refresh_token !== "string" ||
        !data.refresh_token ||
        typeof data.expires_in !== "number" ||
        data.expires_in <= 0
    )
        throw new Error("授权响应不完整");
    return { client, subject, scope, access: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000 };
}

export class Account {
    private state: State = { host: "urn:uuid:" + randomUUID() };
    private tail = Promise.resolve();
    private cancelLogin?: () => void;
    private stopped = false;
    private file: string;
    models: Model[] = [];
    status = "未登录";
    constructor(
        private directory: string,
        private port: number,
    ) {
        this.file = path.join(directory, "session.json");
    }
    private serial<T>(fn: () => Promise<T>) {
        const run = this.tail.then(() => {
            if (this.stopped) throw new Error("插件已停用");
            return fn();
        });
        this.tail = run.then(
            () => {},
            () => {},
        );
        return run;
    }
    async init() {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        try {
            const state = JSON.parse(await readFile(this.file, "utf8"));
            if (!state?.host?.startsWith("urn:uuid:")) throw new Error("授权记录损坏");
            this.state = state;
        } catch (error) {
            if (error.code !== "ENOENT") throw new Error("无法读取授权文件，请检查目录权限和文件格式");
            await this.save(this.state);
        }
        this.status = this.state.session ? "已保存授权，等待同步" : "未登录";
    }
    private async save(state: State) {
        const tmp = this.file + "." + random();
        try {
            await writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
            await rename(tmp, this.file);
            this.state = state;
        } finally {
            await rm(tmp, { force: true });
        }
    }
    private async access() {
        let session = this.state.session;
        if (!session) throw new Error("未授权");
        if (session.expires <= Date.now() + 60000) {
            const response = await tokens({ grant_type: "refresh_token", client_id: session.client, refresh_token: session.refresh });
            session = { ...sessionFromToken(response, session.client, session.subject, session.scope), label: session.label };
            await this.save({ ...this.state, session });
        }
        return session.access;
    }
    token() {
        return this.serial(() => this.access());
    }
    sync() {
        return this.serial(async () => {
            const access = await this.access();
            const result = await readJson(resource + "/models", { headers: { Authorization: "Bearer " + access } });
            if (!Array.isArray(result.models)) throw new Error("无模型目录");
            this.models = result.models
                .filter((m) => m?.visibility === "list" && typeof m.slug === "string" && m.slug.trim())
                .map((m) => ({ slug: m.slug, display_name: typeof m.display_name === "string" ? m.display_name : m.slug }));
            this.status = this.models.length ? "已连接" : "当前账号没有可选模型";
        });
    }
    get label() {
        return this.state.session?.label;
    }
    get connected() {
        return !!this.state.session;
    }
    get pending() {
        return !!this.cancelLogin;
    }
    async login(onSuccess: () => void) {
        if (this.pending || this.stopped) throw new Error("授权任务不可用");
        const current = this.state.session;
        const state = random(),
            nonce = random(),
            verifier = random();
        const host = "127.0.0.1:" + this.port;
        const redirect = "http://" + host + "/auth/callback";
        const params = new URLSearchParams({
            client_id: current?.client ?? "dynamic_agent_client",
            ext_agent_host_id: this.state.host,
            response_type: "code",
            redirect_uri: redirect,
            scope: scopes,
            resource,
            state,
            nonce,
            code_challenge_method: "S256",
            code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        });
        if (!current) params.set("agent_name_hint", "YesImBot ChatGPT");
        let live = true;
        const close = () => {
            live = false;
            clearTimeout(timer);
            server.close();
            this.cancelLogin = undefined;
        };
        const server = createServer((req, res) => {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Referrer-Policy", "no-referrer");
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            if (!live || req.method !== "GET" || req.headers.host !== host || !req.url?.startsWith("/auth/callback?")) {
                res.writeHead(404).end();
                return;
            }
            const q = new URLSearchParams(req.url.slice(req.url.indexOf("?") + 1));
            if (q.get("state") !== state) {
                res.writeHead(403).end();
                return;
            }
            close();
            const client = q.get("client_id") ?? current?.client;
            const code = q.get("code");
            if (q.has("error") || !code || !client || client === "dynamic_agent_client" || (current && current.client !== client)) {
                this.status = "授权已取消或回调无效";
                res.writeHead(400).end(this.status);
                return;
            }
            res.end("已接收授权，请回到 Koishi 控制台查看验证结果。");
            this.status = "正在验证授权";
            void this.serial(async () => {
                const data = await tokens({ grant_type: "authorization_code", client_id: client, code, code_verifier: verifier, redirect_uri: redirect });
                if (typeof data.id_token !== "string") throw new Error("缺少身份令牌");
                const { payload } = await jwtVerify(data.id_token, keys, {
                    issuer,
                    audience: client,
                    algorithms: ["RS256"],
                    requiredClaims: ["sub", "exp", "nonce"],
                });
                if (!payload.sub || payload.nonce !== nonce || (current && payload.sub !== current.subject)) throw new Error("账户验证失败");
                if (this.stopped || this.state.session?.client !== current?.client) throw new Error("授权已过期");
                await this.save({
                    ...this.state,
                    session: {
                        ...sessionFromToken(data, client, payload.sub),
                        label:
                            typeof payload.email === "string" && payload.email.includes("@")
                                ? payload.email.slice(0, 1) + "***@" + payload.email.split("@").at(-1)
                                : "账户 …" + payload.sub.slice(-4),
                    },
                });
                this.status = "已验证，正在同步";
            }).then(onSuccess, () => {
                this.status = "验证失败，请检查账户和套餐授权后重试";
            });
        });
        const timer = setTimeout(() => {
            close();
            this.status = "授权超时";
        }, 300000);
        this.cancelLogin = close;
        await new Promise<void>((resolve, reject) => {
            server.once("error", () => {
                close();
                reject(new Error("回调端口不可用"));
            });
            server.listen(this.port, "127.0.0.1", () => resolve());
        });
        this.status = "等待浏览器授权（5 分钟）";
        return issuer + "/api/accounts/authorize?" + params;
    }
    logout() {
        this.cancelLogin?.();
        return this.serial(async () => {
            let confirmed = false;
            const session = this.state.session;
            this.models = [];
            if (session) {
                try {
                    const { revocation_endpoint: url } = await readJson(issuer + "/.well-known/openid-configuration");
                    if (typeof url === "string" && new URL(url).origin === issuer) {
                        const res = await fetch(url, {
                            method: "POST",
                            redirect: "error",
                            signal: AbortSignal.timeout(10000),
                            body: new URLSearchParams({ token: session.refresh, token_type_hint: "refresh_token", client_id: session.client }),
                        });
                        confirmed = res.status === 200;
                    }
                } catch {
                    confirmed = false;
                }
            }
            await this.save({ host: this.state.host });
            this.status = !session || confirmed ? "已退出" : "已清除本地授权，远程撤销未确认，请在 ChatGPT 设置中断开连接";
        });
    }
    stop() {
        this.stopped = true;
        this.cancelLogin?.();
        return this.tail;
    }
}

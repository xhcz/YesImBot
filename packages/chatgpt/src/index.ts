import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

import type {} from "@koishijs/plugin-console";
import { type Context, Schema } from "koishi";
import type {} from "koishi-plugin-yesimbot";

import { Account, type Model } from "./account";
import { request } from "./responses";

export const name = "yesimbot-chatgpt";
export const inject = ["yesimbot", "console"];
export interface Config {
    providerName: string;
    port: number;
    syncMinutes: number;
}
export const Config: Schema<Config> = Schema.object({
    providerName: Schema.string().default("ChatGPT").description("与核心「外部插件」提供商名称完全一致。修改后使用独立授权记录。"),
    port: Schema.number().min(1024).max(65535).step(1).default(1455).description("本机回调端口，仅授权期间监听 127.0.0.1。远程部署时请使用同端口 SSH 转发。"),
    syncMinutes: Schema.number().min(0).max(1440).step(1).default(60).description("模型目录自动同步间隔（分钟）。设为 0 后仅启动、登录或手动刷新时同步。"),
});
type Action = "status" | "login" | "sync" | "logout";
interface View {
    label?: string;
    name: string;
    port: number;
    connected: boolean;
    pending: boolean;
    status: string;
    models: Model[];
    url?: string;
}
declare module "@koishijs/console" {
    interface Events {
        "yesimbot-chatgpt/manage"(action: Action): Promise<View>;
    }
}
export async function apply(ctx: Context, config: Config) {
    const service = ctx.yesimbot.model;
    if (!service?.registerExternalProvider) throw new Error("需要支持外部提供商的 YesImBot 核心");
    const key = createHash("sha256")
        .update(JSON.stringify([ctx.baseDir, config.providerName]))
        .digest("hex");
    const account = new Account(path.join(homedir(), ".config", "yesimbot-chatgpt", key), config.port);
    let active = true,
        session = new AbortController();
    ctx.on("dispose", () => {
        active = false;
        session.abort();
        return account.stop();
    });
    await account.init();
    if (!active) return;
    const unregister = service.registerExternalProvider(config.providerName, {
        models: () => account.models.map((m) => m.slug),
        async request(body, signal) {
            const combined = AbortSignal.any([signal, session.signal]);
            const access = await account.token();
            combined.throwIfAborted();
            const result = await request(body, access, combined);
            if (!combined.aborted) {
                if (result.status === 429) account.status = "请求或用量受限，请在 ChatGPT 中管理用量";
                else if (result.status === 401 || result.status === 403) account.status = "授权失效或没有模型权限，请检查套餐和授权";
            }
            return result;
        },
    });
    ctx.on("dispose", unregister);
    let refreshing: Promise<void> | undefined;
    function sync() {
        if (!account.connected || !active) return Promise.resolve();
        return (refreshing ??= account
            .sync()
            .then(() => {
                if (active) service.refreshExternalModels();
            })
            .catch(() => {
                account.status = "同步失败，请检查网络或重新授权";
            })
            .finally(() => {
                refreshing = undefined;
            }));
    }
    ctx.console.addEntry({ dev: path.resolve(__dirname, "../client/index.ts"), prod: path.resolve(__dirname, "../dist") });
    ctx.console.addListener(
        "yesimbot-chatgpt/manage",
        async function (this: { auth?: { authority: number; expiredAt: number } }, action) {
            if (!this.auth || !(this.auth.authority >= 4 && this.auth.expiredAt > Date.now())) throw new Error("需要以管理员身份登录 Koishi Console");
            let url: string | undefined;
            try {
                if (action === "login") url = await account.login(() => void sync());
                if (action === "sync") await sync();
                if (action === "logout") {
                    session.abort();
                    await account.logout();
                    session = new AbortController();
                    service.refreshExternalModels();
                }
            } catch {
                throw new Error("操作失败，请检查回调端口、授权状态与文件权限");
            }
            return {
                name: config.providerName,
                label: account.label,
                port: config.port,
                connected: account.connected,
                pending: account.pending,
                status: account.status,
                models: account.models,
                url,
            };
        },
        { authority: 4 },
    );
    if (config.syncMinutes) ctx.setInterval(() => void sync(), config.syncMinutes * 60000);
    void sync();
}

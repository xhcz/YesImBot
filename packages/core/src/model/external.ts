/** A plugin owns credentials and converts Chat Completions payloads to its wire protocol.
 * The saved provider name is a stable binding. No client secrets cross this interface. */
export interface ExternalChatProvider {
    models(): readonly string[];
    request(body: Record<string, unknown>, signal: AbortSignal): Promise<Response>;
}

export class ExternalChatRegistry {
    private entries = new Map<string, { provider: ExternalChatProvider; controller: AbortController }>();
    register(name: string, provider: ExternalChatProvider) {
        if (!name.trim() || this.entries.has(name)) throw new Error("外部提供商名称为空或已注册");
        const entry = { provider, controller: new AbortController() };
        this.entries.set(name, entry);
        return () => {
            if (this.entries.get(name) !== entry) return;
            this.entries.delete(name);
            entry.controller.abort();
        };
    }
    catalog() {
        return [...this.entries].flatMap(([name, { provider }]) => provider.models().map((id) => ({ name, id })));
    }
    transport(name: string): typeof fetch {
        return async (_, init) => {
            const entry = this.entries.get(name);
            if (!entry) throw new Error("外部模型提供商未连接");
            if (typeof init?.body !== "string") throw new Error("外部模型请求格式无效");
            const body = JSON.parse(init.body);
            if (typeof body?.model !== "string" || !entry.provider.models().includes(body.model)) throw new Error("外部模型未授权或已下线");
            const signal = init.signal ? AbortSignal.any([init.signal, entry.controller.signal]) : entry.controller.signal;
            signal.throwIfAborted();
            return entry.provider.request(body, signal);
        };
    }
}

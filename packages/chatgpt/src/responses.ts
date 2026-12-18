import { EventSourceParserStream } from "eventsource-parser/stream";

import { resource } from "./account";

type Json = Record<string, any>;
const namespace = "yesimbot";
export function toResponses(body: Json) {
    const input: Json[] = [];
    for (const m of body.messages) {
        if (m.role === "tool") {
            input.push({
                type: "function_call_output",
                call_id: m.tool_call_id,
                output: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
            });
            continue;
        }
        if (m.content) {
            const content =
                typeof m.content === "string"
                    ? m.content
                    : m.content.map((part: Json) => {
                          if (part.type === "text") return { type: m.role === "assistant" ? "output_text" : "input_text", text: part.text };
                          if (part.type === "image_url" && m.role === "user")
                              return { type: "input_image", image_url: part.image_url.url, detail: part.image_url.detail ?? "auto" };
                          throw new Error("ChatGPT 不支持此消息内容");
                      });
            input.push({ type: "message", role: m.role === "system" ? "developer" : m.role, content });
        }
        for (const call of m.tool_calls ?? [])
            input.push({ type: "function_call", namespace, call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
    const functions = (body.tools ?? []).map((t: Json) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
        strict: false,
    }));
    if (functions.length && body.tool_choice && !["auto", "required", "none"].includes(body.tool_choice)) throw new Error("暂不支持指定函数");
    return {
        model: body.model,
        input,
        store: false,
        stream: true,
        ...(functions.length
            ? { tools: [{ type: "namespace", name: namespace, description: "YesImBot", tools: functions }], tool_choice: body.tool_choice ?? "auto" }
            : {}),
    };
}

function complete(data: Json, body: Json) {
    if (data?.status !== "completed" || !Array.isArray(data.output)) throw new Error("ChatGPT 响应未完成");
    const ids = new Set<string>();
    let content = "";
    const calls: Json[] = [];
    for (const item of data.output) {
        if (item.type === "message") {
            for (const part of item.content) {
                if (part.type !== "output_text" || typeof part.text !== "string") throw new Error("ChatGPT 未返回可用文本");
                content += part.text;
            }
        } else if (item.type === "function_call") {
            if (
                item.namespace !== namespace ||
                !body.tools?.some((t: Json) => t.function.name === item.name) ||
                body.tool_choice === "none" ||
                typeof item.call_id !== "string" ||
                !item.call_id ||
                ids.has(item.call_id)
            )
                throw new Error("工具调用未授权或 ID 无效");
            ids.add(item.call_id);
            let args;
            try {
                args = JSON.parse(item.arguments);
            } catch {
                throw new Error("工具参数解析失败");
            }
            if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("工具参数无效");
            calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
        }
    }
    if (!content && !calls.length) throw new Error("ChatGPT 返回空响应");
    const usage = data.usage ?? {};
    return {
        id: data.id,
        model: body.model,
        object: "chat.completion",
        choices: [
            {
                index: 0,
                finish_reason: calls.length ? "tool_calls" : "stop",
                message: { role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) },
            },
        ],
        usage: {
            prompt_tokens: usage.input_tokens ?? 0,
            completion_tokens: usage.output_tokens ?? 0,
            total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
            prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens ?? 0 },
        },
    };
}

export async function request(body: Json, token: string, signal: AbortSignal) {
    const res = await fetch(resource + "/responses", {
        method: "POST",
        redirect: "error",
        signal,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(toResponses(body)),
    });
    if (!res.ok) {
        await res.body?.cancel();
        return Response.json({ error: { message: "ChatGPT HTTP " + res.status } }, { status: res.status });
    }
    if (!res.body) throw new Error("ChatGPT 没有返回数据流");
    const reader = res.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream({ maxBufferSize: 16 * 1024 * 1024 }))
        .getReader();
    const encoder = new TextEncoder();
    let text = "";
    const chunk = (delta: Json, finish: string | null = null, usage?: Json) =>
        encoder.encode(
            "data: " +
                JSON.stringify({ object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], usage }) +
                "\n\n",
        );
    async function next() {
        while (true) {
            const { done, value } = await reader.read();
            if (done || value.data === "[DONE]") throw new Error("ChatGPT 响应流提前结束");
            let event;
            try {
                event = JSON.parse(value.data);
            } catch {
                throw new Error("ChatGPT 流事件格式错误");
            }
            if (["response.failed", "response.incomplete", "error"].includes(event.type)) throw new Error("ChatGPT 请求未完成");
            if (event.type === "response.output_text.delta" && body.stream && typeof event.delta === "string") {
                text += event.delta;
                return { delta: event.delta };
            }
            if (event.type === "response.completed") return { result: complete(event.response, body) };
        }
    }
    const cancel = () => reader.cancel().catch(() => {});
    if (!body.stream) {
        try {
            return Response.json((await next()).result);
        } finally {
            await cancel();
        }
    }
    return new Response(
        new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { delta, result } = await next();
                    if (!result) {
                        controller.enqueue(chunk({ content: delta }));
                        return;
                    }
                    const choice = result.choices[0],
                        msg = choice.message;
                    if (!msg.content.startsWith(text)) throw new Error("流式文本与最终结果不一致");
                    const rest = msg.content.slice(text.length);
                    if (rest) controller.enqueue(chunk({ content: rest }));
                    if (msg.tool_calls) controller.enqueue(chunk({ tool_calls: msg.tool_calls.map((call, index) => ({ ...call, index })) }));
                    controller.enqueue(chunk({}, choice.finish_reason, result.usage));
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    controller.close();
                    await cancel();
                } catch (error) {
                    controller.error(error);
                    await cancel();
                }
            },
            cancel,
        }),
        { headers: { "content-type": "text/event-stream" } },
    );
}

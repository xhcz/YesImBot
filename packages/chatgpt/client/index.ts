import { send } from "@koishijs/client";
import { defineComponent, h, onMounted, onUnmounted, ref, resolveComponent } from "vue";

import "./style.css";

export default function (ctx) {
    ctx.page({
        name: "YesImBot · ChatGPT",
        path: "/yesimbot-chatgpt",
        icon: "activity",
        authority: 4,
        component: defineComponent({
            setup() {
                const view = ref(),
                    error = ref(""),
                    url = ref(""),
                    busy = ref(false);
                async function run(action = "status") {
                    if (busy.value) return;
                    busy.value = true;
                    try {
                        const result = await send("yesimbot-chatgpt/manage", action);
                        view.value = result;
                        if (result.url) url.value = result.url;
                        if (!result.pending) url.value = "";
                        error.value = "";
                    } catch {
                        error.value = "操作失败。请确认已启用 auth 并以权限等级 4 的管理员登录，检查插件和回调端口。";
                    } finally {
                        busy.value = false;
                    }
                }
                let timer;
                onMounted(() => {
                    void run();
                    timer = setInterval(() => {
                        if (url.value || view.value?.status?.startsWith("正在") || view.value?.status?.startsWith("已验证")) void run();
                    }, 2000);
                });
                onUnmounted(() => clearInterval(timer));
                const button = (text, action, disabled = false) =>
                    h(
                        "button",
                        {
                            disabled: disabled || busy.value,
                            onClick: () => {
                                if (action !== "logout" || confirm("确定断开授权并终止当前请求？")) void run(action);
                            },
                        },
                        text,
                    );
                return () =>
                    h(resolveComponent("k-layout"), {}, () =>
                        h("div", { class: "yib-chatgpt" }, [
                            h("h2", "ChatGPT 订阅"),
                            error.value && h("p", { role: "alert" }, error.value),
                            view.value?.label && h("p", view.value.label),
                            h("p", view.value?.status ?? "读取授权状态…"),
                            h("p", "启用后，所选模型的请求会发送给 OpenAI，消耗此账户的订阅额度。请先确认响应范围和后台任务设置。"),
                            h("div", [
                                button("Continue with ChatGPT", "login", view.value?.pending),
                                button("同步模型", "sync", !view.value?.connected),
                                button("刷新状态", "status"),
                                button("断开连接", "logout", !view.value?.connected && !view.value?.pending),
                            ]),
                            url.value &&
                                h("p", [h("a", { href: url.value, target: "_blank", rel: "noopener noreferrer" }, "在系统浏览器中继续授权（5 分钟有效）")]),
                            h(
                                "p",
                                "浏览器与插件不在同一台机器时，请先转发本机端口 " + (view.value?.port ?? 1455) + " 到宿主机的同一回环端口。请勿公开回调端口。",
                            ),
                            view.value?.connected &&
                                h("p", [
                                    "使用 ChatGPT 套餐 · ",
                                    h("a", { href: "https://chatgpt.com/settings/usage", target: "_blank", rel: "noopener noreferrer" }, "管理用量"),
                                ]),
                            h("h3", "可用模型 · " + (view.value?.models.length ?? 0)),
                            h(
                                "p",
                                "在核心「模型与连接」添加类型为「外部插件」的提供商，名称填写 " +
                                    (view.value?.name ?? "ChatGPT") +
                                    "，选择下列模型后保存，并加入模型组。",
                            ),
                            ...(view.value?.models ?? []).map((m) =>
                                h("div", { class: "model", key: m.slug }, [h("strong", m.display_name), h("code", m.slug)]),
                            ),
                        ]),
                    );
            },
        }),
    });
}

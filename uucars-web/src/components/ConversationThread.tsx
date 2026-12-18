// src/components/ConversationThread.tsx
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { messagesApi } from "@/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";
import type { Order } from "@/types";

// 与后端 MessageCreateRequest 的校验保持一致：正文必填，最多 1000 字。
// 前端校验只为了即时提示；谁能读写、对话是否已关闭仍由 API 判断
const MESSAGE_MAX_LENGTH = 1000;

const messageSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, "Please write a message")
    .max(MESSAGE_MAX_LENGTH, `Message must not exceed ${MESSAGE_MAX_LENGTH} characters`),
});

type MessageFormValues = z.infer<typeof messageSchema>;

interface ConversationThreadProps {
  // 已经读取成功的对话（调用方负责读取，并在对话不存在或无权访问时显示错误）
  order: Order;
  // 小窗里的紧凑样式：消息区自己滚动，输入框固定在底部；默认是对话页里的样式
  compact?: boolean;
  // 每隔多少毫秒重新读取一次消息；不传则只在发送后和重新聚焦窗口时读取。
  // 小窗会一直开着，所以用它定时刷新（暂时没有实时推送）
  refreshMs?: number;
}

// 一个对话里的消息和输入框：对话页和右下角的小窗共用。
// 负责读取消息、把对方的消息标记为已读、发送新消息，以及已关闭对话的只读提示。
// 查询的 key 只包含对话 Id，两处显示同一个对话时共用缓存
export default function ConversationThread({
  order,
  compact = false,
  refreshMs,
}: ConversationThreadProps) {
  const orderId = order.id;
  const user = useAuthStore((state) => state.user);
  const queryClient = useQueryClient();
  const logRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  /* ── 消息列表 ── */
  const { data: messages = [] } = useQuery({
    queryKey: ["messages", orderId],
    queryFn: () => messagesApi.list(orderId),
    refetchInterval: refreshMs,
  });

  /* ── 把对方发给我的消息标记为已读 ── */
  const { mutate: markRead } = useMutation({
    mutationFn: () => messagesApi.markRead(orderId),
    onSuccess: () => {
      // 消息的已读状态变了；收件箱里的未读数也要刷新
      queryClient.invalidateQueries({ queryKey: ["messages", orderId] });
      queryClient.invalidateQueries({ queryKey: ["conversation", orderId] });
      queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
      // 顶栏 Messages 图标上的未读总数也要减少
      queryClient.invalidateQueries({ queryKey: ["unread-count"] });
    },
  });

  // 对方发给我、还没读的消息条数。打开对话时出现未读，或者重新读取后又出现新的未读，就标记一次；
  // 标记成功后会重新读取消息，条数回到 0，不会重复标记
  const unreadFromOthers = messages.filter(
    (m) => m.senderId !== user?.id && m.readAt === null,
  ).length;

  useEffect(() => {
    if (unreadFromOthers > 0) markRead();
  }, [unreadFromOthers, markRead]);

  // 有新消息时滚动到底部。小窗里消息区自己滚动，直接设置滚动位置，不会带动后面的页面；
  // 对话页里整个页面滚动。jsdom 没有实现 scrollIntoView，所以用可选调用
  useEffect(() => {
    if (compact) {
      const log = logRef.current;
      if (log) log.scrollTop = log.scrollHeight;
    } else {
      bottomRef.current?.scrollIntoView?.({ behavior: "smooth" });
    }
  }, [messages.length, compact]);

  /* ── 发送消息 ── */
  const {
    register,
    handleSubmit,
    reset,
    control,
    formState: { errors },
  } = useForm<MessageFormValues>({
    resolver: zodResolver(messageSchema),
    defaultValues: { body: "" },
  });

  const bodyLength = (useWatch({ control, name: "body" }) ?? "").length;

  const sendMutation = useMutation({
    mutationFn: (values: MessageFormValues) => messagesApi.send(orderId, values.body),
    onSuccess: () => {
      reset();
      queryClient.invalidateQueries({ queryKey: ["messages", orderId] });
      queryClient.invalidateQueries({ queryKey: ["my-conversations"] });
    },
    onError: (error) => {
      toast.error(error.message);
      // 发送失败常常是因为对话刚被关闭，重新读取让界面显示最新状态
      queryClient.invalidateQueries({ queryKey: ["conversation", orderId] });
    },
  });

  // 已关闭（Cancelled）的对话只读；已成交的对话仍可以发消息，用来沟通交接
  const isClosed = order.status === "Cancelled";

  return (
    <div className={cn(compact ? "flex min-h-0 flex-1 flex-col" : "space-y-6")}>
      {/* ── 消息：role="log" 让读屏软件在有新消息时朗读 ── */}
      <div
        ref={logRef}
        role="log"
        aria-label="Messages"
        className={cn(
          "space-y-3",
          compact
            ? "min-h-0 flex-1 overflow-y-auto p-3"
            : "rounded-lg border border-border bg-surface p-4",
        )}
      >
        {messages.length === 0 && (
          <p className="text-sm text-text-secondary">No messages yet.</p>
        )}
        {messages.map((message) => {
          const isMine = message.senderId === user?.id;
          return (
            <div
              key={message.id}
              className={cn("flex flex-col", isMine ? "items-end" : "items-start")}
            >
              <div
                className={cn(
                  "max-w-[85%] rounded-lg px-3.5 py-2 text-sm",
                  isMine
                    ? "bg-primary-light text-text-primary"
                    : "border border-border bg-surface text-text-primary",
                )}
              >
                {/* 消息正文按文本显示，保留换行；React 会转义内容，不会当作 HTML */}
                <p className="whitespace-pre-wrap break-words">{message.body}</p>
              </div>
              <p className="mt-1 text-xs text-text-secondary">
                {isMine ? "You" : message.senderUsername} ·{" "}
                {formatDateTime(message.createdAt)}
              </p>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {/* ── 输入框：已关闭的对话只读，改为显示说明 ── */}
      {isClosed ? (
        <p
          role="status"
          className={cn(
            "rounded-md border border-border bg-primary-light p-3 text-sm text-text-secondary",
            compact && "m-3",
          )}
        >
          This conversation is closed. You can still read it, but new messages
          can no longer be sent.
        </p>
      ) : (
        <form
          onSubmit={handleSubmit((values) => sendMutation.mutate(values))}
          className={cn("space-y-2", compact && "border-t border-border p-3")}
        >
          <Label htmlFor={`conversation-reply-${orderId}`}>Write a message</Label>
          <textarea
            id={`conversation-reply-${orderId}`}
            rows={compact ? 2 : 3}
            maxLength={MESSAGE_MAX_LENGTH}
            // 与 ui/input.tsx 的边框、背景和焦点样式保持一致
            className="w-full rounded-md border border-border-strong bg-surface px-3.5 py-2 text-sm text-text-primary
                       placeholder:text-text-muted focus-visible:border-primary focus-visible:outline-none
                       focus-visible:ring-2 focus-visible:ring-primary"
            {...register("body")}
          />
          <div className="flex items-start justify-between gap-3">
            {errors.body ? (
              <p className="text-sm text-danger">{errors.body.message}</p>
            ) : (
              <span />
            )}
            <p className="shrink-0 text-xs text-text-secondary">
              {bodyLength}/{MESSAGE_MAX_LENGTH}
            </p>
          </div>
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="accent"
              size={compact ? "sm" : "default"}
              disabled={sendMutation.isPending}
            >
              {sendMutation.isPending ? "Sending..." : "Send"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

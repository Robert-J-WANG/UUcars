// src/components/ReasonDialog.tsx
import type { ReactNode } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// 与后端 AdminReasonRequest 的校验保持一致：原因必填，最多 150 字
const REASON_MAX_LENGTH = 150;

const reasonSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, "Please give a reason")
    .max(REASON_MAX_LENGTH, `Reason must not exceed ${REASON_MAX_LENGTH} characters`),
});

type ReasonFormValues = z.infer<typeof reasonSchema>;

interface ReasonDialogProps {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  isSubmitting: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}

// Admin 拒绝审核和下架车辆时填写原因。原因会出现在给卖家的通知里。
// 由父组件在点击按钮时渲染、关闭时卸载：每次打开都是一个新表单
export default function ReasonDialog({
  title,
  description,
  confirmLabel,
  isSubmitting,
  onConfirm,
  onClose,
}: ReasonDialogProps) {
  const {
    register,
    handleSubmit,
    control,
    formState: { errors },
  } = useForm<ReasonFormValues>({
    resolver: zodResolver(reasonSchema),
    defaultValues: { reason: "" },
  });

  const reasonLength = (useWatch({ control, name: "reason" }) ?? "").length;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          onSubmit={handleSubmit((values) => onConfirm(values.reason))}
          className="space-y-5"
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="admin-reason">Reason</Label>
            <textarea
              id="admin-reason"
              rows={3}
              maxLength={REASON_MAX_LENGTH}
              placeholder="What does the seller need to change?"
              // 与 ui/input.tsx 的边框、背景和焦点样式保持一致
              className="w-full rounded-md border border-border-strong bg-surface px-3.5 py-2 text-sm text-text-primary
                         placeholder:text-text-muted focus-visible:border-primary focus-visible:outline-none
                         focus-visible:ring-2 focus-visible:ring-primary"
              {...register("reason")}
            />
            <div className="flex items-start justify-between gap-3">
              {errors.reason ? (
                <p className="text-sm text-danger">{errors.reason.message}</p>
              ) : (
                <span />
              )}
              <p className="shrink-0 text-xs text-text-secondary">
                {reasonLength}/{REASON_MAX_LENGTH}
              </p>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" disabled={isSubmitting}>
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

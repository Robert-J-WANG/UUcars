import { carsApi } from "@/api";
import type { CarFormValues } from "@/components/CarForm";
import CarForm from "@/components/CarForm";
import ImageUploader from "@/components/ImageUploader";
import { Button } from "@/components/ui/button";
import { useAuthStore } from "@/stores/authStore";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { toast } from "sonner";

export default function EditCarPage() {
  const { id } = useParams();
  const carId = Number(id);
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const userId = useAuthStore((state) => state.user?.id);

  /* ---------- 请求车辆数据-用于表单回填 --------- */
  const { data: car, isLoading } = useQuery({
    queryKey: ["car", carId],
    queryFn: () => carsApi.getById(carId),
    enabled: !isNaN(carId),
  });

  /* ----------- 更新 mutation ---------- */
  const updateMutation = useMutation({
    mutationFn: (values: CarFormValues) => carsApi.update(carId, values),
    onSuccess: () => {
      toast.success("Changes saved!");
      // 已发布车辆的改动会出现在公开列表和未结束的对话里（对话显示当前价格）
      for (const queryKey of [["car", carId], ["cars"], ["my-listings"], ["conversation"]]) {
        queryClient.invalidateQueries({ queryKey });
      }
      // 已发布的车保存后就改完了，回到进入编辑页之前的页面（车辆详情页或 My Listings）；
      // 直接打开编辑页时没有站内的上一页，回到 My Listings。
      // 草稿还要传图片、提交审核，留在本页
      if (car?.status === "Published") {
        if (location.key !== "default") navigate(-1);
        else navigate("/profile/listings");
      }
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const handleSubmit = async (values: CarFormValues) => {
    updateMutation.mutate(values);
  };

  /* ---------- 提交审核 mutation --------- */
  const submitMutation = useMutation({
    mutationFn: () => carsApi.submit(carId),
    onSuccess: () => {
      toast.success("Submitted for review!");
      navigate("/profile/listings");
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  if (isLoading) return <div className="p-8">Loading...</div>;
  if (!car) return <div className="p-8">Car not found.</div>;

  // 只有车主能编辑，草稿和已发布的车可以编辑，审核中和已售的车不能。
  // 已发布车辆的详情对所有人公开，读得到不代表可以改，所以页面要自己判断车主；
  // 真正的权限仍由后端检查
  const isPublished = car.status === "Published";
  const blockedReason =
    car.sellerId !== userId
      ? "You can only edit your own listings."
      : car.status !== "Draft" && !isPublished
        ? `This car cannot be edited in its current status (${car.status}).`
        : null;

  if (blockedReason) {
    return (
      <div className="mx-auto max-w-3xl p-8 text-center">
        <p className="text-text-secondary">{blockedReason}</p>
        <Button
          variant="outline"
          className="mt-4"
          onClick={() => navigate("/profile/listings")}
        >
          Back to My Listings
        </Button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-8">
      {/* 返回链接：样式和车辆详情页的 Back 一致 */}
      <Link
        to="/profile/listings"
        className="inline-flex items-center gap-1 text-sm text-text-secondary hover:text-text-primary"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Back to My Listings
      </Link>

      <div className="flex items-center justify-between">
        <h1 className="page-title">Edit Car</h1>
        {/* 提交审核按钮：只有草稿需要，已发布的车改完不用重新审核 */}
        {!isPublished && (
          <Button
            onClick={() => submitMutation.mutate()}
            disabled={submitMutation.isPending}
          >
            {submitMutation.isPending ? "Submitting..." : "Submit for Review"}
          </Button>
        )}
      </div>

      {isPublished && (
        <p className="rounded-md bg-warning-light px-4 py-3 text-sm text-text-primary">
          This listing is live. Buyers see your changes as soon as you save them.
        </p>
      )}

      {/* 图片上传 */}
      <ImageUploader carId={carId} images={car.images} />

      {/* 车辆信息表单，defaultValues 填入已有数据 */}
      <CarForm
        defaultValues={{
          title: car.title,
          brand: car.brand,
          model: car.model,
          year: car.year,
          price: car.price,
          mileage: car.mileage,
          description: car.description ?? "",
        }}
        onSubmit={handleSubmit}
        isSubmitting={updateMutation.isPending}
        submitLabel="Save Changes"
        draftKey={`car-draft-${carId}`} // ✅ 新增：每辆车独立的 key
      />
    </div>
  );
}

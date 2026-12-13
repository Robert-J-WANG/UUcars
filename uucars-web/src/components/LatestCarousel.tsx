import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import useEmblaCarousel from "embla-carousel-react";
import Autoplay from "embla-carousel-autoplay";
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { carsApi } from "@/api";
import CarCard from "@/components/CarCard";
import { Button } from "@/components/ui/button";

const CAROUSEL_SIZE = 8;

// 首页的“最新发布”轮播：展示最近发布的几辆车，完整列表在 /cars 页面
export default function LatestCarousel() {
  const { data } = useQuery({
    queryKey: ["cars-latest-carousel"],
    queryFn: () => carsApi.getPaged({ page: 1, pageSize: CAROUSEL_SIZE }),
    staleTime: 5 * 60 * 1000,
  });

  const [emblaRef, emblaApi] = useEmblaCarousel(
    {
      loop: true,
      align: "start",
      slidesToScroll: 1, // 每次滚动 1 张
    },
    [Autoplay({ delay: 3500, stopOnInteraction: true })],
  );

  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (!emblaApi) return;
    emblaApi.on("select", () => {
      setSelectedIndex(emblaApi.selectedScrollSnap());
    });
  }, [emblaApi]);

  if (!data?.items.length) return null;

  return (
    <section className="space-y-4">
      {/* 标题行：左边标题，右边左右箭头 */}
      <div className="flex items-center justify-between">
        <div className="space-y-1">
          <p className="eyebrow">Fresh on UUcars</p>
          <h2 className="section-title text-xl">Latest listings</h2>
          {/* 标题下的短红线：装饰，让区块标题更醒目 */}
          <div className="mt-2 h-1 w-10 rounded-full bg-accent" aria-hidden="true" />
        </div>

        {/* 左右箭头 */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => emblaApi?.scrollPrev()}
            aria-label="Previous"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-border-strong text-text-secondary transition-all duration-150 hover:border-primary hover:bg-primary-light"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            onClick={() => emblaApi?.scrollNext()}
            aria-label="Next"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-border-strong text-text-secondary transition-all duration-150 hover:border-primary hover:bg-primary-light"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 轮播容器：和列表用同一个 CarCard。
          手机一次 1 张完整的卡片（圆点和箭头提示还有更多），平板 2 张，桌面 4 张 */}
      <div ref={emblaRef} className="overflow-hidden">
        <div className="-ml-4 flex">
          {data.items.map((car, index) => (
            <div key={car.id} className="w-full flex-none pl-4 sm:w-1/2 lg:w-1/4">
              <CarCard car={car} imageLoading={index < 4 ? "eager" : "lazy"} />
            </div>
          ))}
        </div>
      </div>

      {/* 点导航 */}
      <div className="flex justify-center gap-1.5">
        {data.items.map((_, i) => (
          <button
            key={i}
            onClick={() => emblaApi?.scrollTo(i)}
            aria-label={`Slide ${i + 1}`}
            className={`h-1.5 rounded-full transition-all duration-200 ${
              i === selectedIndex ? "w-5 bg-primary" : "w-1.5 bg-border-strong"
            }`}
          />
        ))}
      </div>

      {/* 看完轮播后自然看到的位置：查看全部车辆（带上总数） */}
      <div className="flex justify-center pt-2">
        <Button asChild variant="accent">
          <Link to="/cars">
            View all {data.totalCount.toLocaleString("en-NZ")} cars
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </section>
  );
}

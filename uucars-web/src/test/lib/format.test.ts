import {
  parseApiDate,
  formatDate,
  formatMileage,
  formatPrice,
  formatRelativeTime,
} from "@/lib/format";

describe("format", () => {
  it("价格按新西兰元显示，不保留小数", () => {
    expect(formatPrice(18000)).toBe("$18,000");
  });

  it("里程加千位分隔符和单位", () => {
    expect(formatMileage(110000)).toBe("110,000 km");
  });

  it("日期按新西兰习惯显示：日 月 年", () => {
    expect(formatDate("2026-12-12T00:30:00Z")).toBe("12 Dec 2026");
  });

  it("发布时间按距今远近显示", () => {
    // 传入固定的“现在”，结果不随运行测试的日期变化
    const now = new Date("2026-12-12T12:00:00Z").getTime();

    expect(formatRelativeTime("2026-12-12T08:00:00Z", now)).toBe("today");
    expect(formatRelativeTime("2026-12-11T08:00:00Z", now)).toBe("yesterday");
    expect(formatRelativeTime("2026-12-09T08:00:00Z", now)).toBe("3 days ago");
    expect(formatRelativeTime("2026-10-12T08:00:00Z", now)).toBe("2 months ago");
  });

  it("没有时区标记的 API 时间按 UTC 解析", () => {
    // 结果与运行测试的电脑所在时区无关
    expect(parseApiDate("2026-12-11T20:33:06.887").toISOString()).toBe(
      "2026-12-11T20:33:06.887Z",
    );
    // 已经带时区标记的时间保持不变
    expect(parseApiDate("2026-12-11T20:33:06Z").toISOString()).toBe(
      "2026-12-11T20:33:06.000Z",
    );
  });
});

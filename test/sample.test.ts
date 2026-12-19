import { describe, expect, test } from "bun:test";
import { selectItems } from "../src/services/download.ts";
import type { PlannedItem } from "../src/types.ts";

/** A course shaped like the real ones: each module opens with an intro and some close with a wrap-up. */
function plan(): PlannedItem[] {
  const modules = [
    ["Welcome and Course Goals", "Module Introduction", "How AI Products Differ", "AI Capability Types", "Rule-Based to AI-Native"],
    ["Module Introduction", "Framing AI Features as User Problems", "Data Readiness for PMs", "Common Pitfalls in Discovery"],
    ["Module Introduction", "Precision and Recall for PMs", "When Is the Model Good Enough", "Designing Human Oversight"],
    ["Module Introduction", "Bias and Regulatory Risk", "Launch and Monitoring", "Roadmapping AI Products", "Course Wrap-Up"],
  ];
  return modules.flatMap((names, m) =>
    names.map((name, i) => ({
      itemId: `m${m + 1}i${i + 1}`,
      name,
      type: "lecture",
      moduleIndex: m + 1,
      moduleName: `Module ${m + 1}`,
      lessonName: "Lesson",
      itemIndex: i + 1,
    })),
  );
}

describe("selectItems --sample", () => {
  test("spreads the sample across modules instead of taking the first items", () => {
    const picked = selectItems(plan(), { sample: 6, seed: 1 });
    expect(picked).toHaveLength(6);
    expect(new Set(picked.map((item) => item.moduleIndex)).size).toBeGreaterThanOrEqual(3);
  });

  test("never picks welcome, introductions or wrap-ups", () => {
    const names = selectItems(plan(), { sample: 12, seed: 7 }).map((item) => item.name);
    expect(names.some((name) => /welcome|introduction|wrap-up/i.test(name))).toBe(false);
  });

  test("the same seed gives the same sample; another seed gives another", () => {
    const ids = (seed: number) => selectItems(plan(), { sample: 5, seed }).map((item) => item.itemId);
    expect(ids(42)).toEqual(ids(42));
    expect(ids(42)).not.toEqual(ids(43));
  });

  test("keeps course order in the result so files stay numbered as in the syllabus", () => {
    const picked = selectItems(plan(), { sample: 6, seed: 3 });
    const order = picked.map((item) => item.moduleIndex * 100 + item.itemIndex);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("selectItems --sample skips what cannot be downloaded", () => {
  test("never picks quizzes or other items without content (type unknown, ungradedWidget)", () => {
    const withQuizzes = plan().flatMap((item) => [
      item,
      { ...item, itemId: `${item.itemId}q`, name: `${item.name} (quiz)`, type: "unknown" },
      { ...item, itemId: `${item.itemId}w`, name: `${item.name} (widget)`, type: "ungradedWidget" },
    ]);
    const types = selectItems(withQuizzes, { sample: 10, seed: 5 }).map((item) => item.type);
    expect(types.every((type) => type === "lecture" || type === "supplement")).toBe(true);
  });
});

describe("selectItems --items", () => {
  test("downloads exactly the requested ids", () => {
    const picked = selectItems(plan(), { items: ["m3i2", "m1i4"] });
    expect(picked.map((item) => item.itemId)).toEqual(["m1i4", "m3i2"]);
  });
});

describe("selectItems --limit (unchanged)", () => {
  test("still takes the first n items", () => {
    expect(selectItems(plan(), { limit: 2 }).map((item) => item.itemId)).toEqual(["m1i1", "m1i2"]);
  });
});

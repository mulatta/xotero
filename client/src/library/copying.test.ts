import { expect, test } from "vitest";
import { toldCopy } from "./copying.ts";

const nothing = {
  made: 0,
  refused: 0,
  there: 0,
  undecided: 0,
  uploading: 0,
  filesLeft: 0,
  tooOften: 0,
  why: null,
};

test("the message of a copy counts what it made, what was there, and what it left out", () => {
  expect(toldCopy({ ...nothing, made: 1 }, "Shores")).toBe("1 entry copied to Shores.");
  expect(toldCopy({ ...nothing, made: 3, there: 2, filesLeft: 1 }, "Shores")).toBe(
    "3 entries copied to Shores. 2 entries were there already. 1 file left out, because you may not change files there.",
  );
  expect(toldCopy({ ...nothing, there: 1 }, "Shores")).toBe("1 entry was there already.");
  expect(toldCopy({ ...nothing, made: 1, undecided: 2 }, "Shores")).toBe(
    "1 entry copied to Shores. 2 entries copied there before have not reached the server and wait under “Changes to decide”.",
  );
  expect(toldCopy({ ...nothing, uploading: 1 }, "Shores")).toBe(
    "1 entry copied there before has a file that still waits to upload.",
  );
  expect(toldCopy({ ...nothing, made: 2, refused: 1, why: "The disk is full." }, "Shores")).toBe(
    "2 entries copied to Shores. A change of yours was not taken. It is kept under “Changes to decide”. The disk is full.",
  );
  expect(toldCopy({ ...nothing, made: 1, tooOften: 2 }, "Shores")).toBe(
    "1 entry copied to Shores. 2 entries were copied and deleted there too often.",
  );
  expect(toldCopy(nothing, "Shores")).toBeNull();
});

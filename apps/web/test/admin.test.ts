import { describe, expect, it } from "vitest";
import { cents, csv, pageOf, sydneyLocal, sydneyToIso } from "../src/app/(admin)/admin/_lib/text";

describe("admin form values", () => {
  it.each([["9.99", 999], ["$1,234.5", 123450], ["0", 0], ["19.90", 1990], ["1.005", null], ["-5", null], ["", null], ["9e3", null], ["abc", null]])("reads %s as cents", (v, want) => expect(cents(v)).toBe(want));
  it.each([["2027-01-15T09:30", "2027-01-14T22:30:00.000Z"], ["2027-07-15T09:30", "2027-07-14T23:30:00.000Z"], ["2027-04-04", "2027-04-03T13:00:00.000Z"], ["2027-04-05", "2027-04-04T14:00:00.000Z"], ["2027-10-03T12:00", "2027-10-03T01:00:00.000Z"]])("reads %s as Sydney time", (v, want) => { expect(sydneyToIso(v)).toBe(want); expect(sydneyLocal(want).slice(0, v.length)).toBe(v); });
  it("rejects what is not a date", () => { expect(sydneyToIso("soon")).toBeNull(); expect(sydneyToIso("2027-13-45")).toBeNull(); });
  it("keeps page numbers sane", () => expect(["3", "-1", "x", undefined, "1e99"].map(pageOf)).toEqual([3, 1, 1, 1, 10_000]));
});
describe("spreadsheet export", () => {
  it("quotes text and disarms formulas", () => expect(csv([{ a: 'He said "hi", ok', b: "=HYPERLINK(1)", c: -5, d: null, e: { x: 1 } }], ["a", "b", "c", "d", "e"])).toBe('a,b,c,d,e\r\n"He said ""hi"", ok",\'=HYPERLINK(1),-5,,"{""x"":1}"\r\n'));
});

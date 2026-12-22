"use client";
import { useState } from "react";
import { Button, Field } from "@/components/ui";
import { Check } from "./parts";
const LETTERS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Shown as it is typed, because the administrator has to pass it on. Letters and digits that look alike are left out. */
export function PasswordFields() {
  const [v, set] = useState("");
  const make = () => { let out = ""; while (out.length < 16) { const b = crypto.getRandomValues(new Uint8Array(1))[0]!; if (b < 220) out += LETTERS[b % 55]; } set(out.replace(/(.{4})(?=.)/g, "$1-")); };
  return <><div className="flex flex-wrap items-start gap-2"><div className="min-w-0 grow"><Field label="Password" hint="10 to 72 characters. It isn't shown again after you save."><input className="field num" name="password" value={v} onChange={(e) => set(e.target.value)} minLength={10} maxLength={72} required autoComplete="off" autoCapitalize="none" spellCheck={false} /></Field></div><Button type="button" kind="secondary" className="sm:mt-[29px]" onClick={make}>Generate</Button></div>
    <Check name="must_change" on label="Make them choose their own at the first sign-in" hint="Best left on, because you have seen this one." /></>;
}

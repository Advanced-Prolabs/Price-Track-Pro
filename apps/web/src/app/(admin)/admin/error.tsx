"use client";
import { Button, Empty } from "@/components/ui";
export default ({ reset }: { reset: () => void }) => <Empty title="This page didn't load" action={<Button onClick={reset}>Try again</Button>}>Nothing was changed. If it keeps happening, check System health and the website&apos;s logs.</Empty>;

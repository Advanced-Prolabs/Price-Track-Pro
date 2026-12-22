"use client";
import { Button, Empty } from "@/components/ui";
export default ({ reset }: { reset: () => void }) => <Empty title="This page didn't load" action={<Button onClick={reset}>Try again</Button>}>Your products and alerts are safe. If it keeps happening, contact support.</Empty>;

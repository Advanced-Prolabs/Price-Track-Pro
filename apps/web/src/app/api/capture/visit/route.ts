import { takeCapture } from "@/lib/take-capture";
/** Takes a page that the customer opened themselves, when they agreed to that. */
export const POST = (req: Request) => takeCapture(req, true);

/** Set GST_REGISTERED=true only once the business is registered for GST. Until then no page or invoice may mention GST. */
export const gstRegistered = () => process.env.GST_REGISTERED === "true";
export const gstLabel = () => (gstRegistered() ? "Includes GST" : "");

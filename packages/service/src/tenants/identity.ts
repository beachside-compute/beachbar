import { z } from "zod";

export const defaultTenant = "default";
export const tenantId = z.string().regex(/^[a-z0-9]{8,32}$/);

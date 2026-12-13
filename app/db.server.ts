import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { marelviPrisma?: PrismaClient };

export const prisma = globalForPrisma.marelviPrisma ?? new PrismaClient({
  // Use the existing pooler for application traffic; migrations keep DATABASE_URL.
  ...(process.env.DATABASE_URL_POOLED ? {datasources:{db:{url:process.env.DATABASE_URL_POOLED}}} : {}),
  log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
});

if (process.env.NODE_ENV !== "production") globalForPrisma.marelviPrisma = prisma;

import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { DrizzleControlPlaneStore } from "./drizzle-store";
import { ControlPlaneService } from "./service";
import { ControlPlaneError } from "./types";

declare global {
  var __keelControlPlaneService: ControlPlaneService | undefined;
}

export function getControlPlaneService(): ControlPlaneService {
  if (!globalThis.__keelControlPlaneService) {
    globalThis.__keelControlPlaneService = new ControlPlaneService(
      new DrizzleControlPlaneStore()
    );
  }
  return globalThis.__keelControlPlaneService;
}

export function handleApiError(error: unknown): NextResponse {
  if (error instanceof ControlPlaneError) {
    return NextResponse.json(
      { error: error.message, details: error.details },
      { status: error.httpStatus }
    );
  }
  if (error instanceof ZodError) {
    return NextResponse.json(
      { error: "Validation error", details: error.flatten() },
      { status: 400 }
    );
  }

  const message =
    error instanceof Error ? error.message : "Internal server error";
  const isDbUnavailable =
    message.includes("ECONNREFUSED") ||
    message.includes("connect") ||
    message.includes("does not exist");

  return NextResponse.json(
    {
      error: isDbUnavailable
        ? "Database unavailable. Ensure PostgreSQL is running (docker compose up -d) and schema is pushed."
        : message,
    },
    { status: isDbUnavailable ? 503 : 500 }
  );
}

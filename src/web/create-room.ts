import { ensureBrowserSession } from "./room-client";
import { requestJsonWithRetry } from "./api-request";

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{16}$/u;

export async function openNewRoom(displayName: string, gameType: string, ruleSetId: string) {
  await ensureBrowserSession(displayName);
  const { response, data } = await requestJsonWithRetry<{
    roomId?: string;
    error?: string;
  }>(
    "/api/rooms",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        gameType,
        ruleSetId,
      }),
    },
    {
      maxAttempts: 1,
      attemptTimeoutMs: 30_000,
      totalTimeoutMs: 30_000,
      readErrorBody: true,
    },
  );
  const body = data ?? {};
  if (
    !response.ok ||
    typeof body.roomId !== "string" ||
    !ROOM_ID_PATTERN.test(body.roomId)
  ) {
    throw new Error(body.error);
  }
  location.assign(`/r/${body.roomId}`);
}

export function roomCreationError(failure: unknown) {
  return failure instanceof Error && failure.message === "room.capacity_reached"
    ? "房间数量已达上限，请稍后再试。"
    : "建房失败，请检查网络后重试。";
}

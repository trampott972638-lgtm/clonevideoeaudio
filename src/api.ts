export let csrf = "";
export const setCsrf = (value: string) => {
  csrf = value;
};
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T>(
  url: string,
  options: RequestInit = {},
  key?: string,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch("/api" + url, {
      ...options,
      headers: {
        ...(options.body && !(options.body instanceof FormData)
          ? { "Content-Type": "application/json" }
          : {}),
        ...(csrf ? { "x-csrf-token": csrf } : {}),
        ...(key ? { "idempotency-key": key } : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new ApiError(
      "Conexão interrompida. Confira a fila antes de enviar novamente.",
      0,
    );
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(
      body.error || "Não foi possível concluir a solicitação.",
      response.status,
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

// fetch has no browser upload progress events. XHR reports bytes actually sent
// to our server; 100% is upload completion, not provider clone completion.
export function uploadVoice(
  form: FormData,
  key: string,
  onProgress: (percentage: number | null) => void,
): Promise<{ id: string; voice_id: string }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/voices");
    request.timeout = 300000;
    if (csrf) request.setRequestHeader("x-csrf-token", csrf);
    request.setRequestHeader("idempotency-key", key);
    request.upload.onprogress = (event) =>
      onProgress(
        event.lengthComputable
          ? Math.min(100, Math.floor((event.loaded / event.total) * 100))
          : null,
      );
    request.upload.onload = () => onProgress(100);
    const interrupted = () =>
      reject(
        new ApiError(
          "Conexão interrompida. Confira a fila antes de enviar novamente.",
          0,
        ),
      );
    request.onerror = interrupted;
    request.ontimeout = interrupted;
    request.onabort = interrupted;
    request.onload = () => {
      let body;
      try {
        body = JSON.parse(request.responseText) ?? {};
      } catch {
        reject(
          new ApiError(
            "Resposta inválida ao enviar os áudios. Confira a fila antes de repetir.",
            request.status,
          ),
        );
        return;
      }
      if (request.status < 200 || request.status >= 300) {
        reject(
          new ApiError(
            typeof body.error === "string"
              ? body.error
              : "Não foi possível enviar os áudios.",
            request.status,
          ),
        );
        return;
      }
      if (typeof body.id !== "string" || typeof body.voice_id !== "string") {
        reject(
          new ApiError(
            "Resposta incompleta. Confira a fila antes de repetir.",
            request.status,
          ),
        );
        return;
      }
      resolve(body);
    };
    onProgress(0);
    request.send(form);
  });
}
export type Voice = {
  id: string;
  name: string;
  status: string;
  has_sample: boolean;
  created_at: string;
  duration_seconds: number | null;
  error: string | null;
  adjust_text: boolean;
  clone_progress?: {
    phase: "preparing" | "cloning";
    current: number;
    total: number;
  } | null;
  samples: {
    id: string;
    position: number;
    name: string;
    duration_seconds: number | null;
  }[];
};
export type Job = {
  id: string;
  kind: "clone" | "generate" | "delete";
  voice_id: string;
  status: string;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  has_audio: boolean;
  text: string | null;
  voice_name: string;
  duration_seconds: number | null;
};
export type Session = {
  role: "admin" | "user";
  user: { id: string; username: string; name: string; menuAccess?:import('./menu-access').MenuAccess } | null;
  csrf: string;
  model: string;
  limits: {
    maxFiles: number;
    maxFileMB: number;
    maxTotalMB: number;
    maxSampleSeconds: number;
    maxText: number;
    maxTextV4: number;
  };
};

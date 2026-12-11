import { http } from "./httpClient";

export const chatApi = {
  sendMessage: (message, history = []) =>
    http.post("/chat", { message, history }),
};

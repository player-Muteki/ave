import { Library } from "@ave/client-sdk";

export const library = new Library((method, params) => window.ave.call(method, params));

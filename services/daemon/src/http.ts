import { EnvHttpProxyAgent, install, setGlobalDispatcher } from "undici";

/** Pi's CLI sets an HTTP dispatcher, but its library entry point leaves that to
 * the host. Never send loopback model requests through a configured proxy. */
export function workstationProxy(env: NodeJS.ProcessEnv) {
  const httpProxy = env.http_proxy || env.HTTP_PROXY;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY;
  if (!httpProxy && !httpsProxy) return;
  const noProxy = [env.no_proxy || env.NO_PROXY, "localhost", "127.0.0.1", "::1", "[::1]"].filter(Boolean).join(",");
  return new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy });
}

// Only called from the dedicated Daemon process. Keep fetch and dispatcher on
// the same Undici release, including in Electron's embedded Node runtime.
export function installWorkstationProxy() {
  const proxy = workstationProxy(process.env);
  if (proxy) {
    setGlobalDispatcher(proxy);
    install();
  }
  return proxy;
}

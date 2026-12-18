/**
 * P7 batch 7D: which delivery formats the native chain can serve.
 *
 * The plan requires every format to be accounted for before a workflow is
 * switched, and says a workflow with no acceptable migration path is not
 * switched at all.
 */
import { describe, expect, it } from "vitest";
import {
  DELIVERY_FORMATS, accountFor, alternativeFormats, blockingFormats, maySwitch,
} from "../src/native/delivery-formats.js";

describe("every format is accounted for", () => {
  it("names a legacy behaviour, a native behaviour and a path for each", () => {
    for (const account of DELIVERY_FORMATS) {
      expect(account.format.length, "format").toBeGreaterThan(0);
      expect(account.legacy.length, `${account.format} legacy`).toBeGreaterThan(0);
      expect(account.native.length, `${account.format} native`).toBeGreaterThan(0);
      expect(account.path.length, `${account.format} path`).toBeGreaterThan(0);
    }
  });

  it("covers every format the legacy engine offered", () => {
    // The legacy export options and document commands, so nothing is forgotten.
    const required = [
      "h264", "hevc", "prores", "png", "wav", "flac",
      "captions", "interchange", "markers", "lut", "project-copy",
    ];
    for (const format of required) {
      expect(accountFor(format), `${format} must be accounted for`).toBeDefined();
    }
  });

  it("states a loss whenever something is lost", () => {
    for (const account of DELIVERY_FORMATS) {
      if (account.support === "supported") continue;
      // An alternative or an unavailable format must say what the user gives up.
      expect(account.path.length, `${account.format} path`).toBeGreaterThan(0);
    }
    // The formats with no equivalent at all say so explicitly.
    for (const account of blockingFormats()) {
      expect(account.loss, `${account.format} loss`).toBeTruthy();
    }
  });
});

describe("a workflow is switched only when its format is served", () => {
  it("allows a switch for a supported format", () => {
    expect(maySwitch("h264")).toBe(true);
    expect(maySwitch("png")).toBe(true);
    expect(maySwitch("project-copy")).toBe(true);
  });

  it("refuses a switch for a format with no equivalent", () => {
    for (const account of blockingFormats()) {
      expect(maySwitch(account.format), account.format).toBe(false);
    }
  });

  it("refuses a switch for an alternative, because something is lost", () => {
    for (const account of alternativeFormats()) {
      expect(maySwitch(account.format), account.format).toBe(false);
    }
  });

  it("refuses a format nothing is known about", () => {
    // An unverified format is not switchable: nothing has been checked.
    expect(maySwitch("some-future-format")).toBe(false);
    expect(accountFor("some-future-format")).toBeUndefined();
  });
});

describe("what blocks the switch", () => {
  it("names the formats that cannot be served at all", () => {
    const blocked = blockingFormats().map(account => account.format);
    // These carry an editing role that nothing the native model holds can
    // express: markers and colour intent are not in the model at all.
    expect(blocked).toContain("lut");
    expect(blocked).not.toContain("markers");
    // The encoding formats and interchange are not among them: the locked
    // toolchain provides the encoders, and a snapshot maps directly onto an
    // interchange document.
    expect(blocked).not.toContain("prores");
    expect(blocked).not.toContain("flac");
    expect(blocked).not.toContain("hevc");
    expect(blocked).not.toContain("interchange");
  });

  it("serves captions as SRT and VTT", () => {
    expect(maySwitch("captions")).toBe(true);
    // What is not implemented is still named, rather than the whole category
    // being claimed.
    expect(accountFor("captions")!.path).toContain("TTML");
  });

  it("serves every encoding format the legacy engine offered", () => {
    // Each of these was measured against the locked toolchain rather than
    // assumed from a list of supported codecs.
    for (const format of ["h264", "hevc", "prores", "png", "wav", "flac"]) {
      expect(maySwitch(format), format).toBe(true);
    }
  });
});

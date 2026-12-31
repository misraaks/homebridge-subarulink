import { describe, expect, it } from "vite-plus/test";

import { defaultApiHost } from "../src/subaruClient";
import { CookieJar } from "../src/subarulink";

describe("CookieJar RFC-6265", () => {
  it("enforces host-only, domain, path boundaries, Secure flag, and atomic serialization", () => {
    const jar = new CookieJar();
    const loginUrl = new URL("https://mobileapi.prod.subarucs.com/g2v33/login.json");
    const now = 1_800_000_000_000;

    jar.updateFromResponse(
      loginUrl,
      [
        "JSESSIONID=0000abc:node1=xyz; Path=/; Secure; HttpOnly",
        "SUBARU_WAF=waf_token_99; Domain=.subarucs.com; Path=/; Secure",
        "SCOPED=path_val; Path=/g2v33; Secure",
        "EVIL=injected; Domain=example.com; Path=/",
        "EXPIRED_NOW=gone; Max-Age=0; Path=/",
      ],
      now,
    );

    // Cross-domain cookie and Max-Age=0 must be rejected
    expect(jar.size).toBe(3);

    // Exact host + matching path (longest path first)
    const verifyHeader = jar.getCookieHeader(
      new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
      now,
    );
    expect(verifyHeader.startsWith("SCOPED=path_val; ")).toBe(true);
    expect(verifyHeader).toContain("JSESSIONID=0000abc:node1=xyz");
    expect(verifyHeader).toContain("SUBARU_WAF=waf_token_99");

    // Strict path boundary: /g2v33 must NOT match /g2v33foo
    const boundaryHeader = jar.getCookieHeader(
      new URL("https://mobileapi.prod.subarucs.com/g2v33foo/bar"),
      now,
    );
    expect(boundaryHeader).not.toContain("SCOPED=path_val");

    // Subdomain isolation: host-only JSESSIONID must not leak; domain-scoped SUBARU_WAF must match
    const subHeader = jar.getCookieHeader(
      new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
      now,
    );
    expect(subHeader).not.toContain("JSESSIONID");
    expect(subHeader).toContain("SUBARU_WAF=waf_token_99");

    // Secure cookies must not be sent over plain HTTP
    const httpHeader = jar.getCookieHeader(
      new URL("http://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
      now,
    );
    expect(httpHeader).toBe("");

    // Export -> import round-trip preserves host_only & raw coded_value
    const exported = jar.exportCookies("mobileapi.prod.subarucs.com", now);
    const byName = Object.fromEntries(exported.map((c) => [c.name, c]));
    expect(byName.JSESSIONID?.host_only).toBe(true);
    expect(byName.JSESSIONID?.coded_value).toBe("0000abc:node1=xyz");
    expect(byName.SUBARU_WAF?.host_only).toBe(false);

    const jar2 = new CookieJar();
    jar2.importCookies(exported, "mobileapi.prod.subarucs.com", now / 1000, now);
    expect(
      jar2.getCookieHeader(
        new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      ),
    ).toContain("JSESSIONID=0000abc:node1=xyz");
    expect(
      jar2.getCookieHeader(
        new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      ),
    ).not.toContain("JSESSIONID");
  });

  it("expires imported Max-Age cookies relative to created_at and applies CAN fallback", () => {
    const now = 1_800_000_000_000;

    const jarExpired = new CookieJar();
    expect(() => {
      jarExpired.importCookies(
        [
          {
            name: "SHORT",
            value: "abc",
            coded_value: "abc",
            domain: "mobileapi.prod.subarucs.com",
            host_only: true,
            path: "/",
            expires: "",
            max_age: "60",
            secure: true,
            httponly: true,
            samesite: "",
          },
        ],
        "mobileapi.prod.subarucs.com",
        now / 1000 - 120,
        now,
      );
    }).toThrow(/expired/i);
    expect(jarExpired.size).toBe(0);

    // CAN default host fallback when domain is blank
    const jarCan = new CookieJar();
    jarCan.importCookies(
      [
        {
          name: "JSESSIONID",
          value: "CAN_TOKEN",
          coded_value: "CAN_TOKEN",
          domain: "",
          host_only: true,
          path: "/",
          expires: "",
          max_age: "",
          secure: true,
          httponly: true,
          samesite: "",
        },
      ],
      defaultApiHost("CAN"),
      now / 1000,
      now,
    );
    expect(
      jarCan.getCookieHeader(
        new URL("https://mobileapi.ca.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      ),
    ).toContain("JSESSIONID=CAN_TOKEN");
    expect(
      jarCan.getCookieHeader(
        new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      ),
    ).toBe("");
  });

  it("rolls back atomically on invalid cookie and keeps empty Domain= host-only", () => {
    const now = 1_800_000_000_000;

    const jarBad = new CookieJar();
    expect(() => {
      jarBad.importCookies(
        [
          {
            name: "JSESSIONID",
            value: "GOOD",
            domain: "mobileapi.prod.subarucs.com",
            host_only: true,
            path: "/",
          },
          { name: "BAD", value: "X", domain: "bad host/evil", host_only: true, path: "/" },
        ],
        "mobileapi.prod.subarucs.com",
        now / 1000,
        now,
      );
    }).toThrow();
    expect(jarBad.size).toBe(0);

    // Empty Domain= attribute must be ignored (keeping host-only cookie per RFC-6265 §5.2.3)
    const jarEmptyDom = new CookieJar();
    jarEmptyDom.updateFromResponse(
      new URL("https://mobileapi.prod.subarucs.com/g2v33/login.json"),
      ["JSESSIONID=EMPTY_DOM; Domain=; Path=/; Secure"],
      now,
    );
    expect(
      jarEmptyDom.getCookieHeader(
        new URL("https://mobileapi.prod.subarucs.com/g2v33/validateSession.json"),
        now,
      ),
    ).toContain("JSESSIONID=EMPTY_DOM");
    expect(
      jarEmptyDom.getCookieHeader(
        new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/validateSession.json"),
        now,
      ),
    ).toBe("");
  });
});

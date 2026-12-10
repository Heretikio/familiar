# Strict CSP fixture

A page whose Content Security Policy forbids eval and inline scripts, the way
some large sites do. `test/firefox/csp.test.mjs` reads its policy and its list,
and runs the Firefox evaluation routes against it in a context where code
built from strings is refused.

For a check by hand in a real browser, serve this folder over http (a policy in
a `file:` page is not always applied) and open it in an agent tab:

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory test/fixtures/csp-strict
```

The page says "Eval on this page: refused (EvalError)" when the policy is in
force. Then `javascript_tool` with `document.querySelectorAll("#items li").length`
must answer `3`, and `eval("1")` must come back as an EvalError with a note
about the page's policy.

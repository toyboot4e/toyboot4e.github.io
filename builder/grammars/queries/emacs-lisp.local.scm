; Local patch — NOT from Helix, NOT overwritten by vendor.sh (appended after the
; Helix query in highlight.ts, so it wins via last-pattern-wins).
;
; The grammar only tokenises a fixed set of special forms (setq, let, …); macros
; like setopt parse as a plain symbol, so colour them as keywords in head position.
(list
  .
  (symbol) @keyword
  (#any-of? @keyword "setopt"))

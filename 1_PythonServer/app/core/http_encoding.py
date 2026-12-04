def accepts_gzip(value: str) -> bool:
    wildcard = False
    for item in value.lower().split(","):
        coding, _, parameters = item.strip().partition(";")
        if coding.strip() not in {"gzip", "*"}:
            continue
        try:
            quality = float(parameters.strip().removeprefix("q=")) if parameters else 1.0
        except ValueError:
            continue
        if coding.strip() == "gzip":
            return 0 < quality <= 1
        wildcard = 0 < quality <= 1
    return wildcard

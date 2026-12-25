package io.github.nuttakulsv.thailandpost;

/** Everything that can go wrong, sorted by what you would do about it. */
public class ThailandPostException extends RuntimeException {
    public enum Code { INVALID_INPUT, UNAUTHORIZED, OVER_QUOTA, REJECTED, UNREACHABLE }

    private final Code code;

    public ThailandPostException(Code code, String message) {
        this(code, message, null);
    }

    public ThailandPostException(Code code, String message, Throwable cause) {
        super(message, cause);
        this.code = code;
    }

    public Code code() {
        return code;
    }
}

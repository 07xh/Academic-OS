package io.github.x07xh.xiaoxu.data

/** Build-time environment boundary; no runtime fallback between origins or credentials. */
internal data class CloudAuthEnvironment private constructor(
    val emailAuth: Boolean,
    val baseUrl: String,
    val cookieName: String,
    val preferencesName: String,
    val keyAlias: String
) {
    fun acceptsCookie(value: String): Boolean =
        if (emailAuth) SIGNED_COOKIE.matches(value) else LEGACY_COOKIE.matches(value)

    fun extractCookie(header: String?): String? {
        if (header == null || header.any { it == '\r' || it == '\n' }) return null
        val pair = header.substringBefore(';')
        val prefix = cookieName + "="
        if (!pair.startsWith(prefix)) return null
        return pair.removePrefix(prefix).takeIf(::acceptsCookie)
    }

    companion object {
        private val SIGNED_COOKIE = Regex("^[A-Za-z0-9._~%+/=-]{20,512}$")
        private val LEGACY_COOKIE = Regex("^[A-Za-z0-9_-]{43}$")

        fun forStaging(staging: Boolean): CloudAuthEnvironment =
            if (staging) CloudAuthEnvironment(
                true, "https://auth-staging.dorm-os-dk9.pages.dev",
                "__Secure-xiaoxu_auth_session", "xiaoxu_auth_center_v1", "xiaoxu_auth_center_cookie_aes_v1"
            ) else CloudAuthEnvironment(
                false, "https://dorm-os-dk9.pages.dev",
                "__Host-xiaoxu_session", "xiaoxu_owner_v1", "xiaoxu_owner_cookie_aes_v1"
            )
    }
}

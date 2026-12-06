package io.github.x07xh.xiaoxu.data

import org.junit.Assert.*
import org.junit.Test

class CloudAuthEnvironmentTest {
    @Test fun signedCookieRoundTripPreservesWireEncoding() {
        val env = CloudAuthEnvironment.forStaging(true)
        for (value in listOf(
            "syntheticToken1234567890.signature%2B%2F%3D",
            "syntheticToken1234567890.signature+/=",
            "syntheticToken1234567890.signature_-"
        )) {
            assertTrue(env.acceptsCookie(value))
            assertEquals(value, env.extractCookie(env.cookieName + "=" + value + "; Path=/; Secure; HttpOnly"))
        }
        for (value in listOf("a".repeat(513), "bad token".repeat(4), "token\r\nInjected: header", "a".repeat(20)+";bad")) {
            assertFalse(env.acceptsCookie(value))
        }
        assertNull(env.extractCookie(env.cookieName + "=" + "a".repeat(20) + "\r\nInjected: header"))
        assertNull(env.extractCookie("__Host-xiaoxu_session=" + "a".repeat(43)))
    }

    @Test fun environmentsNeverShareCredentialsOrOrigins() {
        val prod = CloudAuthEnvironment.forStaging(false)
        val staging = CloudAuthEnvironment.forStaging(true)
        assertFalse(prod.emailAuth)
        assertTrue(staging.emailAuth)
        assertNotEquals(prod.baseUrl, staging.baseUrl)
        assertNotEquals(prod.cookieName, staging.cookieName)
        assertNotEquals(prod.preferencesName, staging.preferencesName)
        assertNotEquals(prod.keyAlias, staging.keyAlias)
        assertEquals("a".repeat(43), prod.extractCookie(prod.cookieName + "=" + "a".repeat(43) + "; Secure"))
        assertFalse(prod.acceptsCookie("a".repeat(43) + ".signature%3D"))
    }
}

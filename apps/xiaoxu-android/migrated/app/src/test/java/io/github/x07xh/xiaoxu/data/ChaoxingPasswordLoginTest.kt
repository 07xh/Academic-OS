package io.github.x07xh.xiaoxu.data

import android.util.Base64
import java.net.URLDecoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class ChaoxingPasswordLoginTest {
    @Test fun formEncryptsCredentialsAndUsesOnlyTheRequiredOfficialFields() {
        val password = "sample-password-739".toCharArray()
        val form = try {
            ChaoxingPasswordLoginProtocol.buildForm("  sample-student  ", password)
                .toString(Charsets.UTF_8)
        } finally {
            password.fill('\u0000')
        }
        assertFalse(form.contains("sample-student"))
        assertFalse(form.contains("sample-password-739"))
        val fields = form.split("&").associate { pair ->
            val parts = pair.split("=", limit = 2)
            URLDecoder.decode(parts[0], "UTF-8") to
                URLDecoder.decode(parts.getOrElse(1) { "" }, "UTF-8")
        }
        assertEquals("-1", fields["fid"])
        assertEquals("https://i.chaoxing.com", fields["refer"])
        assertEquals("true", fields["t"])
        assertEquals("", fields["validate"])
        assertEquals("0", fields["independentId"])
        assertFalse(fields.containsKey("doubleFactorLogin"))
        assertFalse(fields.containsKey("forbidotherlogin"))
        for (name in listOf("uname", "password")) {
            val encrypted = Base64.decode(fields.getValue(name), Base64.NO_WRAP)
            assertTrue(encrypted.isNotEmpty())
            assertEquals(0, encrypted.size % 16)
        }
    }

    @Test fun successfulOfficialResponseRequiresUidAndFiltersForeignCookieDomains() {
        val result = ChaoxingPasswordLoginProtocol.parseResponse(
            200,
            """{"status":true}""",
            listOf(
                "UID=123456789; Domain=.chaoxing.com; Path=/; Secure; HttpOnly",
                "fid=123; Domain=.chaoxing.com; Path=/; Secure",
                "evil=1; Domain=.not-chaoxing.example; Path=/"
            )
        )
        assertEquals("123456789", result.uid)
        assertEquals(2, result.cookies.size)
        assertTrue(result.cookies.none { it.startsWith("evil=") })
    }

    @Test fun verificationChallengeFallsBackToOfficialPageInsteadOfRetryingOrBypassing() {
        val error = try {
            ChaoxingPasswordLoginProtocol.parseResponse(
                200,
                """{"status":false,"msg2":"需要验证码或二次验证"}""",
                listOf("UID=123456789; Domain=.chaoxing.com; Path=/")
            )
            throw AssertionError("expected official verification fallback")
        } catch (expected: ChaoxingPasswordLoginException) {
            expected
        }
        assertEquals("interactive_login_required", error.code)
        assertTrue(error.message.orEmpty().contains("验证码"))
    }

    @Test fun successWithoutUidCookieIsNotAcceptedAsAUsableSession() {
        val error = try {
            ChaoxingPasswordLoginProtocol.parseResponse(
                200,
                """{"status":true}""",
                listOf("JSESSIONID=opaque; Domain=.chaoxing.com; Path=/; Secure")
            )
            throw AssertionError("expected missing UID rejection")
        } catch (expected: ChaoxingPasswordLoginException) {
            expected
        }
        assertEquals("interactive_login_required", error.code)
    }

    @Test fun redirectsAndNonOfficialCookieDomainsAreRejected() {
        val redirect = try {
            ChaoxingPasswordLoginProtocol.parseResponse(
                302, "", listOf("UID=123456789; Domain=.chaoxing.com; Path=/")
            )
            throw AssertionError("expected redirect rejection")
        } catch (expected: ChaoxingPasswordLoginException) {
            expected
        }
        assertEquals("interactive_login_required", redirect.code)

        val foreignCookie = try {
            ChaoxingPasswordLoginProtocol.parseResponse(
                200,
                """{"status":true}""",
                listOf("UID=123456789; Domain=.example.com; Path=/")
            )
            throw AssertionError("expected foreign cookie rejection")
        } catch (expected: ChaoxingPasswordLoginException) {
            expected
        }
        assertEquals("interactive_login_required", foreignCookie.code)
    }
}

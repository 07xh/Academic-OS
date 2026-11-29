package io.github.x07xh.xiaoxu

import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class NativeSchoolConnectLoginTest {
    @Test fun chaoxingQrEntryUsesTheOfficialPassportLoginPage() {
        val raw = NativeSchoolConnectActivity.CHAOXING_LOGIN_URL
        val uri = Uri.parse(raw)
        assertEquals("https", uri.scheme)
        assertEquals("passport2.chaoxing.com", uri.host)
        assertEquals("/login", uri.path)
        assertEquals("true", uri.getQueryParameter("newversion"))
        assertEquals("https://i.chaoxing.com", uri.getQueryParameter("refer"))
        assertTrue(NativeSchoolConnectActivity.navigationAllowed("chaoxing", raw))
    }

    @Test fun chaoxingLoginDoesNotAllowLookalikePassportHosts() {
        assertFalse(NativeSchoolConnectActivity.navigationAllowed(
            "chaoxing", "https://passport2.chaoxing.com.attacker.example/login"
        ))
        assertFalse(NativeSchoolConnectActivity.navigationAllowed(
            "chaoxing", "http://passport2.chaoxing.com/login"
        ))
    }
}

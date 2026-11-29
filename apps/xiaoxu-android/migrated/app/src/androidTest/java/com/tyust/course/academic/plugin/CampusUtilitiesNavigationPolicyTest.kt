package com.tyust.course.academic.plugin

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.x07xh.xiaoxu.NativeSchoolConnectActivity
import io.github.x07xh.xiaoxu.data.CampusUtilitiesPortal
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CampusUtilitiesNavigationPolicyTest {
    @Test
    fun campusUtilitiesOnlyAllowsTheOfficialHttpsOriginAndItsExactCasReturn() {
        val official = CampusUtilitiesPortal.HOME
        assertTrue(NativeSchoolConnectActivity.navigationAllowed("campus_utilities", official))
        assertTrue(NativeSchoolConnectActivity.extractionAllowed("campus_utilities", official))

        assertFalse(NativeSchoolConnectActivity.navigationAllowed(
            "campus_utilities", "http://mobile-ykt.ncwu.edu.cn/"))
        assertFalse(NativeSchoolConnectActivity.navigationAllowed(
            "campus_utilities", "https://mobile-ykt.ncwu.edu.cn.evil.example/"))
        assertFalse(NativeSchoolConnectActivity.navigationAllowed(
            "campus_utilities", "https://mobile-ykt.ncwu.edu.cn:8443/"))
        assertFalse(NativeSchoolConnectActivity.extractionAllowed(
            "campus_utilities", "https://authserver.ncwu.edu.cn/authserver/login"))

        val validCas = "https://authserver.ncwu.edu.cn/authserver/login" +
            "?service=https%3A%2F%2Fmobile-ykt.ncwu.edu.cn%2F"
        assertTrue(NativeSchoolConnectActivity.navigationAllowed("campus_utilities", validCas))

        val untrustedCas = "https://authserver.ncwu.edu.cn/authserver/login" +
            "?service=https%3A%2F%2Fexample.com%2F"
        assertFalse(NativeSchoolConnectActivity.navigationAllowed("campus_utilities", untrustedCas))
    }
}

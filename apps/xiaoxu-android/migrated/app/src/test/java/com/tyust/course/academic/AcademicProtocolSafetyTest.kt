package com.tyust.course.academic

import kotlinx.coroutines.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.security.KeyPairGenerator
import java.security.interfaces.RSAPublicKey
import javax.crypto.Cipher
import okio.ByteString.Companion.decodeBase64
import okio.ByteString.Companion.toByteString

class AcademicProtocolSafetyTest {
    @Test fun interruptedResponseBodiesRetryOnlyReadOnlyRequests() = runBlocking {
        val server = MockWebServer()
        // After a body disconnect OkHttp postpones the failed route. Dual-stack
        // localhost can then select an address family this server is not listening on.
        // Pin the listener and request to one endpoint so this isolates body retries.
        server.start(InetAddress.getByName("127.0.0.1"), 0)
        try {
            val school = AcademicCoreTest.testSchool(server, AcademicSystem.QZ).apply {
                domain = "127.0.0.1:${server.port}"
            }
            val session = AcademicSessionStore().session(school.id, "test", school.fullBasePath)
            val transport = AcademicHttpTransport(school, session)
            server.enqueue(MockResponse().setBody("partial data").setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
            server.enqueue(MockResponse().setBody("complete data"))
            assertEquals("complete data", transport.get(transport.appUrl("read")).text)
            assertEquals(2, server.requestCount)
            server.enqueue(MockResponse().setBody("partial write reply").setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
            try { transport.writeGet(transport.appUrl("write")); fail("An interrupted write body must stay unconfirmed") }
            catch (e: AcademicException) { assertEquals(AcademicStatus.RESULT_UNKNOWN, e.status) }
            assertEquals(3, server.requestCount)
        } finally { server.shutdown() }
    }

    @Test fun accountTransactionsAreReentrantAndSerial() = runBlocking {
        val session = AcademicSessionStore().session("school", "account", "https://school.example/")
        var active = 0
        var maximum = 0
        coroutineScope {
            (0..2).map { async {
                session.withProtocolLock {
                    session.withProtocolLock {
                        active++
                        maximum = maxOf(maximum, active)
                        delay(10)
                        active--
                    }
                }
            } }.awaitAll()
        }
        assertEquals(1, maximum)
    }

    @Test fun base64AndHexRsaBothUsePkcs1AndUtf8() {
        val key = KeyPairGenerator.getInstance("RSA").apply { initialize(1024) }.generateKeyPair()
        val public = key.public as RSAPublicKey
        val text = "Test-中文-123"
        val b64 = AcademicCrypto.rsaBase64(public.modulus.toByteArray().toByteString().base64(), public.publicExponent.toByteArray().toByteString().base64(), text)
        val hex = AcademicCrypto.rsaHex(public.modulus.toString(16), public.publicExponent.toString(16), text)
        val decrypt = Cipher.getInstance("RSA/ECB/PKCS1Padding").apply { init(Cipher.DECRYPT_MODE, key.private) }
        assertEquals(text, decrypt.doFinal(b64.decodeBase64()!!.toByteArray()).toString(Charsets.UTF_8))
        assertEquals(text, decrypt.doFinal(hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()).toString(Charsets.UTF_8))
    }

    @Test fun aspNetSelectionReloadsViewstateAndTheActualRowControl() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val school = AcademicCoreTest.testSchool(server, AcademicSystem.ZF_OLD)
            val session = AcademicSessionStore().session(school.id, "a", school.fullBasePath)
            val adapter = ZfOldAcademicAdapter(school, session, AcademicHttpTransport(school, session))
            val url = server.url("/jsxsd/xsxk.aspx").toString()
            server.enqueue(MockResponse().setBody(aspPage("view-one", "row-one")))
            server.enqueue(MockResponse().setBody(aspPage("view-two", "row-two")))
            server.enqueue(MockResponse().setBody("""{"success":true}"""))
            val context = CourseContext(session.epoch, listOf(CourseScope("scope", "选课", listUrl=url)))
            val course = adapter.listCourses(context, CourseQuery()).single()
            val section = adapter.listSections(course).single()
            assertEquals(AcademicStatus.SUCCESS, adapter.select(SelectionTarget(course, section, true)).status)
            server.takeRequest()
            server.takeRequest()
            val body = server.takeRequest().body.readUtf8()
            assertTrue(body.contains("__VIEWSTATE=view-two"))
            assertTrue(body.contains("row-two=on"))
            assertFalse(body.contains("row-one"))
            assertTrue(body.contains("Button1="))
            assertFalse(body.contains("Button2="))
        } finally { server.shutdown() }
    }

    @Test fun anonymousAjaxErrorCannotBeAcceptedAsLogin() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val school = AcademicCoreTest.testSchool(server, AcademicSystem.QZ)
            val session = AcademicSessionStore().session(school.id, "a", school.fullBasePath)
            val adapter = QzAcademicAdapter(school, session, AcademicHttpTransport(school, session))
            server.enqueue(MockResponse().setBody("""<form><input type="password"></form>"""))
            assertEquals(AcademicStatus.SESSION_EXPIRED, adapter.validateSession().status)
            assertNull(server.takeRequest().getHeader("X-Requested-With"))
        } finally { server.shutdown() }
    }

    private fun aspPage(viewstate: String, row: String) = """
        <form action="xsxk.aspx" method="post">
        <input type="hidden" name="__VIEWSTATE" value="$viewstate">
        <table><tr><th>课程代码</th><th>课程名称</th><th>教师姓名</th><th>上课时间</th><th>操作</th></tr>
        <tr><td>C1</td><td>测试课程</td><td>测试教师</td><td>周一</td><td><input type="checkbox" name="$row" value="on"></td></tr></table>
        <input type="submit" name="Button1" value=" 立即提交 ">
        <input type="submit" name="Button2" value="其他按钮">
        </form>
    """
}

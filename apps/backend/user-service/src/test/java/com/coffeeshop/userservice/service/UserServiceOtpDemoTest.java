package com.coffeeshop.userservice.service;

import com.coffeeshop.userservice.config.JwtUtil;
import com.coffeeshop.userservice.dto.OtpRequest;
import com.coffeeshop.userservice.dto.OtpResponse;
import com.coffeeshop.userservice.repository.AttendanceRecordRepository;
import com.coffeeshop.userservice.repository.BranchRepository;
import com.coffeeshop.userservice.repository.CustomerPasswordResetTokenRepository;
import com.coffeeshop.userservice.repository.HrAttendanceRepository;
import com.coffeeshop.userservice.repository.LoyaltyTransactionRepository;
import com.coffeeshop.userservice.repository.SalaryHistoryRepository;
import com.coffeeshop.userservice.repository.StaffShiftRepository;
import com.coffeeshop.userservice.repository.UserRepository;
import org.junit.jupiter.api.Test;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;

/**
 * No SMS provider is wired up, so the OTP of a few demo numbers (app.otp.demo-phones) is returned to the page.
 * Every other number must still get only "OTP sent": returning its code would let anyone sign in as that customer.
 */
class UserServiceOtpDemoTest {

    private UserService service(String demoPhones) {
        UserService service = new UserService(
                mock(UserRepository.class),
                mock(BranchRepository.class),
                mock(CustomerPasswordResetTokenRepository.class),
                mock(StaffShiftRepository.class),
                mock(AttendanceRecordRepository.class),
                mock(HrAttendanceRepository.class),
                mock(LoyaltyTransactionRepository.class),
                mock(SalaryHistoryRepository.class),
                new BCryptPasswordEncoder(4),
                mock(JwtUtil.class),
                null);
        ReflectionTestUtils.setField(service, "otpDemoPhones", demoPhones);
        return service;
    }

    private static OtpRequest request(String phone) {
        OtpRequest request = new OtpRequest();
        request.setPhone(phone);
        request.setPurpose("LOGIN");
        return request;
    }

    @Test
    void returnsTheCodeForADemoNumber_andThatCodeSignsIn() {
        UserService service = service("0900000001, 0900 000 002");

        OtpResponse response = service.requestCustomerOtp(request("0900000002"));

        assertTrue(response.getDemoOtp() != null && response.getDemoOtp().matches("\\d{6}"));
        assertDoesNotThrow(() -> ReflectionTestUtils.invokeMethod(
                service, "verifyAndConsumeOtp", "0900000002", "LOGIN", response.getDemoOtp()));
    }

    @Test
    void neverReturnsTheCodeForAnotherNumber() {
        OtpResponse response = service("0900000001").requestCustomerOtp(request("0912345678"));

        assertNull(response.getDemoOtp());
        assertEquals("OTP da duoc gui", response.getMessage());
    }

    @Test
    void returnsTheCodeForEveryNumber_whenTheListIsAStar() {
        UserService service = service("*");

        OtpResponse response = service.requestCustomerOtp(request("0912345678"));

        assertTrue(response.getDemoOtp() != null && response.getDemoOtp().matches("\\d{6}"));
        assertDoesNotThrow(() -> ReflectionTestUtils.invokeMethod(
                service, "verifyAndConsumeOtp", "0912345678", "LOGIN", response.getDemoOtp()));
    }

    @Test
    void neverReturnsTheCodeWhenNoDemoNumberIsSet() {
        assertNull(service("").requestCustomerOtp(request("0900000001")).getDemoOtp());
        assertNull(service(null).requestCustomerOtp(request("0900000001")).getDemoOtp());
    }
}

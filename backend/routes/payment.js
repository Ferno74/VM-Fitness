const express = require('express');
const router = express.Router();
const Razorpay = require('razorpay');
const crypto = require('crypto');
const Payment = require('../models/Payment');
const User = require('../models/User');
const { protect } = require('../middleware/authMiddleware');

const PLANS = { 
  plan_basic: 99900, 
  plan_pro: 199900,
  plan_elite: 299900
};

// Route to get Razorpay public key for frontend
router.get('/key', (req, res) => {
  res.json({ key: process.env.RAZORPAY_KEY_ID });
});

router.post('/create-order', protect, async (req, res) => {
  try {
    const { planId } = req.body;
    if (!PLANS[planId]) return res.status(400).json({ message: 'Invalid plan selected' });

    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });

    const order = await razorpay.orders.create({ 
      amount: PLANS[planId], 
      currency: 'INR', 
      receipt: `receipt_${Date.now()}` 
    });

    await Payment.create({ 
      userId: req.user._id, 
      razorpayOrderId: order.id, 
      plan: planId, 
      amount: PLANS[planId], 
      status: 'pending' 
    });

    res.json({ id: order.id, amount: order.amount, currency: order.currency });
  } catch (error) {
    console.error('Razorpay Error:', error);
    res.status(500).json({ message: 'Failed to create payment order.' });
  }
});

router.post('/verify-signature', protect, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: 'Missing payment verification fields' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'hex');
    const receivedBuf = Buffer.from(String(razorpay_signature), 'hex');
    if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      return res.status(400).json({ message: 'Invalid payment signature' });
    }

    // Atomic idempotency & ownership guard: only transition a pending payment owned by req.user
    const payment = await Payment.findOneAndUpdate(
      { razorpayOrderId: razorpay_order_id, userId: req.user._id, status: 'pending' },
      { razorpayPaymentId: razorpay_payment_id, razorpaySignature: razorpay_signature, status: 'success' },
      { new: true }
    );

    if (!payment) {
      const existing = await Payment.findOne({ razorpayOrderId: razorpay_order_id, userId: req.user._id });
      if (existing && existing.status === 'success') {
        return res.json({ success: true, message: 'Payment already verified.', alreadyProcessed: true });
      }
      return res.status(404).json({ message: 'Payment record not found' });
    }

    // Extend membership using the server-stored plan from Payment (never trust client planId)
    const user = await User.findById(req.user._id);
    if (!user) {
      await Payment.findByIdAndUpdate(payment._id, { status: 'pending' });
      return res.status(404).json({ message: 'User not found' });
    }

    let currentExpiry =
      user.membershipStatus === 'active' && user.membershipExpiry && user.membershipExpiry > Date.now()
        ? new Date(user.membershipExpiry)
        : new Date();
    currentExpiry.setDate(currentExpiry.getDate() + 30);

    user.membershipStatus = 'active';
    user.membershipType = payment.plan.replace('plan_', '');
    user.membershipExpiry = currentExpiry;

    try {
      await user.save();
    } catch (saveErr) {
      await Payment.findByIdAndUpdate(payment._id, { status: 'pending' });
      throw saveErr;
    }

    res.json({ success: true, message: 'Membership activated successfully!' });
  } catch (error) {
    console.error('Verify Error:', error);
    res.status(500).json({ message: 'Failed to verify payment.' });
  }
});

module.exports = router;

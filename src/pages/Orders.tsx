import React, { useEffect, useState } from 'react';
import { fetchMyOrders } from '../lib/orderHistory';
import { fetchProductById } from '../lib/catalogue';
import { handleFirestoreError, OperationType, useAuth, isQuotaError } from '../lib/auth';
import { Order, useCart, Product } from '../store/useCart';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { SEO } from '../components/SEO';
import { Package, ArrowRight, Sparkles, HelpCircle, Activity, CheckCircle2, Clock, Truck, FileCheck, RefreshCw, RotateCcw, ShoppingBag, Building2, ChevronDown, Download } from 'lucide-react';
import toast from 'react-hot-toast';
import { downloadReceipt, receiptAvailable } from '../lib/orderReceipt';

/** Finished orders start folded to their summary row; open ones start unfolded. */
const FINISHED_STATUSES = new Set(['delivered', 'takeaway', 'cancelled']);

const TIMELINE_STEPS = [
  { id: 'pending', label: 'Order Placed', desc: 'We received your order', icon: FileCheck },
  { id: 'confirmed', label: 'Processing', desc: 'Preparing dispatch', icon: Package },
  { id: 'shipped', label: 'On the Way', desc: 'Out for delivery', icon: Truck },
  { id: 'delivered', label: 'Delivered', desc: 'Order completed', icon: CheckCircle2 }
];

const PICKUP_TIMELINE_STEPS = [
  { id: 'pending', label: 'Order Placed', desc: 'We received your order', icon: FileCheck },
  { id: 'confirmed', label: 'Confirmed', desc: 'Preparing your pickup', icon: Package },
  { id: 'ready', label: 'Ready for Pickup', desc: 'Waiting at store', icon: ShoppingBag },
  { id: 'takeaway', label: 'Take Away', desc: 'Order completed', icon: CheckCircle2 }
];

function OrderTimeline({ order }: { order: Order }) {
  if (order.status === 'cancelled') {
    return (
      <div className="py-4 px-4 bg-red-500/10 rounded-xl border border-red-500/20 text-red-500 text-center font-black text-[10px] uppercase tracking-widest flex items-center justify-center gap-2 mb-6">
         Order Cancelled
      </div>
    );
  }
  
  const isPickup = order.shippingDetails?.address?.includes('Store Pickup');
  const steps = isPickup ? PICKUP_TIMELINE_STEPS : TIMELINE_STEPS;
  
  let normalizedStatus = order.status === 'processing' ? 'confirmed' : order.status;
  if (isPickup && normalizedStatus === 'delivered') normalizedStatus = 'takeaway';
  if (isPickup && normalizedStatus === 'shipped') normalizedStatus = 'ready';

  const currentIndex = steps.findIndex(s => s.id === normalizedStatus);
  const activeIndex = currentIndex === -1 ? 0 : currentIndex;

  const formatDate = (timestamp: number) => {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit'
    }).format(new Date(timestamp));
  }

  return (
    <div className="w-full border border-border bg-secondary/30 rounded-2xl p-6 sm:p-8 mb-6 overflow-hidden">
      <div className="flex flex-col relative space-y-8 sm:space-y-0 sm:flex-row sm:justify-between sm:px-2">
        
        {/* Desktop Active/Background Line */}
        <div className="hidden sm:block absolute top-[1.25rem] left-[12%] right-[12%] h-[2px] bg-border -z-10"></div>
        <div 
          className="hidden sm:block absolute top-[1.25rem] left-[12%] h-[2px] bg-primary transition-all duration-700 delay-300 -z-10" 
          style={{ width: `${(activeIndex / (steps.length - 1)) * 76}%` }}
        ></div>

        {steps.map((step, index) => {
          const isActive = index <= activeIndex;
          const isCurrent = index === activeIndex;
          const Icon = step.icon;
          
          let dateStr = '';
          if (index === 0) dateStr = formatDate(order.createdAt);
          else if (isCurrent && order.updatedAt) dateStr = formatDate(order.updatedAt);
          else if (isActive && order.updatedAt && index === steps.length - 1) dateStr = formatDate(order.updatedAt);
          
          return (
            <div key={step.id} className="flex sm:flex-col items-start sm:items-center relative z-10 sm:w-1/4">
               {/* Mobile vertical lines */}
               {index !== steps.length - 1 && (
                 <div className="sm:hidden absolute left-5 top-10 bottom-[-32px] w-[2px] bg-border -z-10"></div>
               )}
               {index !== steps.length - 1 && isActive && (
                 <div 
                   className="sm:hidden absolute left-5 top-10 w-[2px] bg-primary -z-10 transition-all duration-700" 
                   style={{ 
                     bottom: activeIndex > index ? '-32px' : '50%',
                   }}
                 ></div>
               )}

              <div className={`w-10 h-10 md:w-12 md:h-12 rounded-full border-2 flex items-center justify-center shrink-0 mb-0 sm:mb-4 mt-1 sm:mt-0
                ${isActive 
                  ? 'border-primary bg-primary shadow-[0_0_15px_rgba(0,184,83,0.3)]' 
                  : 'border-border bg-background text-muted-foreground'
                } transition-all duration-500`}
              >
                {isActive ? (
                  <div className="w-full h-full rounded-full bg-background flex items-center justify-center">
                    <Icon className={`w-4 h-4 md:w-5 md:h-5 ${isCurrent ? 'animate-pulse text-primary' : 'text-primary'}`} />
                  </div>
                ) : (
                  <Icon className="w-4 h-4 md:w-5 md:h-5" />
                )}
              </div>
              
              <div className="flex flex-col ml-5 sm:ml-0 sm:items-center sm:text-center mt-0 sm:mt-1 min-h-[3rem]">
                <span className={`text-[11px] md:text-xs font-black uppercase tracking-widest ${isActive ? 'text-foreground' : 'text-muted-foreground'}`}>
                  {step.label}
                </span>
                <span className={`text-[10px] mt-1 font-bold leading-snug ${isActive ? 'text-muted-foreground' : 'text-muted-foreground/50'}`}>
                  {step.desc}
                </span>
                {(isActive && dateStr) ? (
                  <span className="text-[9px] font-mono text-primary font-bold mt-2 flex items-center gap-1 sm:justify-center bg-primary/10 px-2 py-0.5 rounded-full w-fit">
                    {dateStr}
                  </span>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  );
}

export function Orders() {
  const { user, loading: authLoading } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [reorderingId, setReorderingId] = useState<string | null>(null);
  // Only the cards the customer has toggled; the rest follow their status.
  const [openById, setOpenById] = useState<Record<string, boolean>>({});
  const { addItem } = useCart();

  const handleReceipt = async (order: Order) => {
    try {
      await downloadReceipt(order);
    } catch (err) {
      console.error(err);
      toast.error('Could not open the receipt. Please try again.');
    }
  };
  const navigate = useNavigate();

  const handleOrderAgain = async (order: Order) => {
    if (reorderingId) return;
    setReorderingId(order.id);
    let itemsAdded = 0;
    try {
      for (const item of order.items || []) {
        const product = (item as any).product || item;
        const qty = item.quantity || 1;
        
        // Skip promo free gifts from historical orders (they are awarded dynamically per new order eligibility)
        if (
          product.id === 'promo-free-gift' ||
          (typeof product.name === 'string' && product.name.includes('[FREE PROMO GIFT]')) ||
          (product.price === 0 && typeof product.name === 'string' && product.name.toLowerCase().includes('free'))
        ) {
          continue;
        }

        if (product.id) {
          try {
            // The live product from Supabase, so the cart gets today's price.
            // Firestore is frozen since Stage 2 and would add a stale one.
            const data = await fetchProductById(String(product.id));
            if (data) {
              if (data.inStock !== false && !data.isDeactivated) {
                addItem(data, qty);
                itemsAdded++;
                continue;
              }
            }
          } catch (e) {
            console.warn("Could not check product stock, falling back to snapshot", e);
          }
        }
        
        if (product.name) {
          addItem({
            id: product.id || `order-item-${Date.now()}-${Math.random()}`,
            name: product.name,
            price: product.price || 0,
            imageUrl: product.imageUrl || '',
            category: product.category || 'General',
            description: product.description || '',
            unit: product.unit || 'unit',
            stock: 999,
            inStock: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            ...product
          }, qty);
          itemsAdded++;
        }
      }
      
      if (itemsAdded > 0) {
        toast.success(`Added ${itemsAdded} item${itemsAdded > 1 ? 's' : ''} to cart`);
        navigate('/cart');
      } else {
        toast.error("Items from this order are no longer available.");
      }
    } catch(err) {
      console.error(err);
      toast.error("Failed to re-order items.");
    } finally {
      setReorderingId(null);
    }
  };

  useEffect(() => {
    async function fetchOrders() {
      if (!user) return;
      try {
        setLoading(true);

        // Orders live in Supabase. The server returns them in the shape
        // Firestore used to, already newest-first.
        const mine = await fetchMyOrders();
        if (!mine.ok) throw new Error(mine.reason || 'Could not load your orders.');
        setOrders((mine.orders ?? []) as Order[]);
      } catch (error: any) {
        if (isQuotaError(error)) {
           toast.error("Database limit reached. Could not load history.");
           setOrders([]);
        } else {
          handleFirestoreError(error, OperationType.LIST, 'orders');
        }
      } finally {
        setLoading(false);
      }
    }
    
    if (!authLoading) {
      fetchOrders();
    }
  }, [user, authLoading]);

  if (authLoading) {
    return (
      <div className="max-w-7xl mx-auto px-4 py-36 text-center text-muted-foreground font-mono text-xs uppercase tracking-widest flex flex-col items-center justify-center gap-4 bg-background">
        <span className="w-8 h-8 rounded-full border-t-2 border-primary animate-spin"></span>
        FETCHING SECURITY TOKENS & ORDER BOARDS...
      </div>
    );
  }
  
  if (!user) return <Navigate to="/" replace />;

  return (
    <div className="max-w-4xl mx-auto px-4 py-16 w-full bg-background text-foreground animate-fade-in">
      <SEO 
        title="Your Order History" 
        description="Track the real-time status and delivery progress of your FreshNLocal Co. fresh produce and organic crop orders."
      />
      <div className="flex items-end justify-between border-b border-border pb-6 mb-12">
        <div className="space-y-1.5ClassName bg-transparent">
          <span className="glass-pill">History Desk</span>
          <h1 className="text-3xl md:text-5xl font-sans font-black uppercase text-foreground tracking-tight mt-2.5">
            Order Board Logs
          </h1>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-20 text-muted-foreground font-mono text-xs uppercase tracking-widest animate-pulse">
          Querying safe servers...
        </div>
      ) : orders.length === 0 ? (
        <div className="text-center py-24 border border-dashed border-border rounded-[32px] bg-secondary flex flex-col items-center gap-6 p-8">
          <Package className="w-12 h-12 text-primary opacity-80" />
          <div className="space-y-1">
            <h3 className="text-base font-black uppercase tracking-tight text-foreground">No historical orders lodged</h3>
            <p className="text-muted-foreground text-xs font-semibold max-w-xs mx-auto">
              Your active credential has zero historical purchase logs. Start building your order basket!
            </p>
          </div>
          <Link to="/shop" className="slice-btn-primary px-8 py-4 text-[10px] flex items-center gap-1.5 mt-2 shadow-none">
            Shop Catalog Now <ArrowRight className="w-4 h-4 text-white" />
          </Link>
        </div>
      ) : (
        <div className="space-y-8">
          {orders.map((order) => {
            const isOpen = openById[order.id] ?? !FINISHED_STATUSES.has(order.status);
            const detailsId = `order-details-${order.id}`;
            const orderLabel = order.orderNumber || `#FNL-${order.id.slice(0, 8).toUpperCase()}`;
            return (
            <div key={order.id} className="slice-card p-6 lg:p-8 space-y-6">
              
              {/* Header metrics */}
              <div className={`flex flex-col md:flex-row md:items-center justify-between gap-6 font-sans ${isOpen ? 'pb-6 border-b border-border' : ''}`}>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-6 text-[10px] uppercase font-extrabold text-muted-foreground">
                  <div className="space-y-1">
                    <span className="text-muted-foreground text-[8px] tracking-[0.15em] block font-black">LOG NUMBER</span>
                    <span className="font-mono text-foreground tracking-wider text-xs block">
                      {order.orderNumber || `#FNL-${order.id.slice(0, 8).toUpperCase()}`}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <span className="text-muted-foreground text-[8px] tracking-[0.15em] block font-black">TIMESTAMP</span>
                    <span className="text-foreground text-xs block">{new Date(order.createdAt).toLocaleDateString()}</span>
                  </div>
                  <div className="space-y-1 col-span-2 md:col-span-1">
                    <span className="text-muted-foreground text-[8px] tracking-[0.15em] block font-black">
                      SETTLEMENT AMOUNT
                    </span>
                    <span className="text-primary text-xs font-black block">
                      {order.customerType === 'horeca' && order.totalAmount === 0 ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-yellow-500/10 text-yellow-600 border border-yellow-500/25 text-[10px] font-black uppercase tracking-wider shadow-2xs">
                          <Building2 className="w-3.5 h-3.5 text-yellow-600 shrink-0" /> Pricing Pending
                        </span>
                      ) : (
                        <span className="text-xs sm:text-sm font-black flex items-center gap-2">
                          <span>₹{order.totalAmount.toFixed(2)}</span>
                          {order.customerType === 'horeca' && (
                            <span className="text-[8px] font-black uppercase text-primary tracking-wider bg-primary/10 border border-primary/20 px-1.5 py-0.5 rounded-md">
                              B2B Settled
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                  </div>
                  {order.customerType !== 'horeca' && ((order.pointsEarned ?? Math.floor((order.totalAmount || 0) / 100) * 2) > 0) && (
                    <div className="space-y-1 col-span-2 md:col-span-1">
                      <span className="text-muted-foreground text-[8px] tracking-[0.15em] block font-black">
                        FNL POINTS
                      </span>
                      <span className={`text-[11px] font-black flex items-center gap-1 ${order.pointsAwarded ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                        🪙 +{order.pointsEarned ?? Math.floor((order.totalAmount || 0) / 100) * 2} PTS {order.pointsAwarded ? '(Added)' : '(On Delivery)'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between md:justify-end gap-3">
                  <span className={`px-4.5 py-2.5 rounded-full text-[9px] font-black uppercase tracking-widest border ${
                    order.status === 'pending' ? 'bg-yellow-500/10 text-yellow-500 border-yellow-500/25' :
                    (order.status === 'processing' || order.status === 'confirmed') ? 'bg-blue-500/10 text-blue-500 border-blue-500/25' :
                    (order.status === 'shipped' || order.status === 'ready') ? 'bg-purple-500/10 text-purple-500 border-purple-500/25' :
                    (order.status === 'delivered' || order.status === 'takeaway') ? 'bg-primary/10 text-primary border-primary/25 shadow-sm' :
                    'bg-red-500/10 text-red-500 border-red-500/25'
                  }`}>
                    {order.status}
                  </span>
                  <button
                    type="button"
                    onClick={() => setOpenById(prev => ({ ...prev, [order.id]: !isOpen }))}
                    aria-expanded={isOpen}
                    aria-controls={detailsId}
                    aria-label={`${isOpen ? 'Hide' : 'Show'} details for order ${orderLabel}`}
                    className="inline-flex items-center gap-1.5 min-h-11 px-3 rounded-full border border-border bg-background text-[9px] font-black uppercase tracking-widest text-foreground hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    {isOpen ? 'Hide' : 'Details'}
                    <ChevronDown aria-hidden="true" className={`w-4 h-4 motion-safe:transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {isOpen && (
              <div id={detailsId} className="space-y-6">
              <OrderTimeline order={order} />

              {/* Items List */}
              <div className="space-y-4 divide-y divide-border">
                {order.items.map((item, index) => {
                  const product = (item.product || item) as unknown as Product;
                  return (
                    <div key={index} className="flex justify-between items-center pt-4 first:pt-0">
                      <div className="flex items-center gap-4">
                        {product.imageUrl ? (
                          <div className="w-16 aspect-[4/3] rounded-xl overflow-hidden bg-white dark:bg-white border border-border flex-shrink-0">
                            <img src={product.imageUrl || undefined} alt={product.name} loading="lazy" className="w-full h-full object-contain object-center" />
                          </div>
                        ) : (
                          <div className="w-16 aspect-[4/3] bg-background border border-border rounded-xl flex items-center justify-center flex-shrink-0">
                            <Package className="w-4.5 h-4.5 text-muted-foreground" />
                          </div>
                        )}
                        <div>
                          <p className="font-extrabold text-xs uppercase text-foreground tracking-wide">{product.name}</p>
                          <p className="text-[9px] text-muted-foreground font-bold uppercase tracking-wider mt-0.5">
                            {order.customerType === 'horeca' && (product.price || 0) === 0 ? (
                              `REQUIREMENT: ${item.quantity} ${product.unit || 'units'}`
                            ) : (
                              `QUANTITY: ${item.quantity} × ₹${product.price || 0}`
                            )}
                          </p>
                        </div>
                      </div>
                      <div className="font-sans font-black text-sm text-foreground">
                        {order.customerType === 'horeca' && (product.price || 0) === 0 ? (
                          <span className="inline-flex items-center gap-1 text-yellow-600 bg-yellow-500/10 border border-yellow-500/25 px-2.5 py-1 rounded-md text-[9px] font-black uppercase tracking-wider">
                            <Building2 className="w-3 h-3 shrink-0 text-yellow-600" /> Pricing Pending
                          </span>
                        ) : (
                          `₹${((product.price || 0) * item.quantity).toFixed(2)}`
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Destination logistics block */}
              <div className="flex flex-col gap-4">
                {order.shippingDetails && (
                  <div className="bg-background border border-border p-5 rounded-2xl flex flex-col md:flex-row gap-8 justify-between text-xs font-semibold leading-relaxed">
                    <div className="space-y-1.5">
                      <h4 className="font-black text-[9px] uppercase tracking-wider text-primary">Consignee Card</h4>
                      <p className="text-foreground">{order.shippingDetails.name || 'Gourmet Customer'}</p>
                      <p className="text-muted-foreground font-mono text-xxs tracking-wider">{order.shippingDetails.phone}</p>
                    </div>
                    <div className="space-y-1.5 max-w-sm">
                      <h4 className="font-black text-[9px] uppercase tracking-wider text-primary">Consignment Port</h4>
                      <p className="text-foreground font-medium">{order.shippingDetails.address}</p>
                    </div>
                  </div>
                )}
                
                <div className="flex flex-col sm:flex-row justify-end gap-3 pt-2">
                  {receiptAvailable(order) && (
                    <button
                      type="button"
                      onClick={() => handleReceipt(order)}
                      className="w-full sm:w-auto px-6 py-3.5 rounded-full border border-border bg-background text-foreground text-[10px] font-black uppercase tracking-widest flex items-center justify-center gap-2 hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      <Download aria-hidden="true" className="w-3.5 h-3.5" />
                      Download Receipt
                    </button>
                  )}
                  <button 
                    onClick={() => handleOrderAgain(order)}
                    disabled={reorderingId === order.id}
                    className="slice-btn-primary w-full sm:w-auto px-6 py-3.5 text-[10px] flex items-center justify-center gap-2 group shadow-sm disabled:opacity-50"
                  >
                    {reorderingId === order.id ? (
                      <>
                        <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                        Reordering...
                      </>
                    ) : (
                      <>
                        <RotateCcw className="w-3.5 h-3.5 transition-transform group-hover:-rotate-90 duration-300" />
                        Reorder
                      </>
                    )}
                  </button>
                </div>
              </div>
              </div>
              )}

            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
